import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DatabaseError } from "@eyadex/db";
import { FieldCipher } from "@eyadex/secrets";

import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import { readJob, readUploadRows, seedUploadRow } from "./pdf-job-fixtures.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import {
  insertPublishJob,
  publishJobOf,
  renamePatient,
  seedPublishWorld,
  setClinicStatus,
  sourcesOf,
  wrapWithLostCommitAck,
  wrapWithTransportErrorOnReject,
} from "./pdf-publish-fixtures.ts";
import {
  APPLIED,
  LOST,
  OWN,
  createUploadLedger,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";
import { clearReadyWriteBlock, installReadyWriteBlock } from "./pdf-lock-fixtures.ts";

const { app, ledger, store, claim, close } = createUploadLedger();
const cipher = new FieldCipher(new Map([[3, randomBytes(32)]]), 3);
const publication = { cipher, plainLength: 4096 };

beforeEach(() => {
  clearReadyWriteBlock();
  resetUploadWorld();
});

afterAll(async () => {
  clearReadyWriteBlock();
  resetUploadWorld();
  await close();
});

describe("PDF publication fencing and failure evidence", () => {
  it("answers lost_lease for wrong token, attempt, fence, clinic or mismatched lease identity", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const base = publishJobOf(lease);

    for (const bad of [
      { ...base, leaseToken: randomUUID() },
      { ...base, attempt: base.attempt + 1 },
      { ...base, fence: base.fence + 1n },
      { ...base, clinicId: world.otherClinicId },
      { ...base, invoiceId: randomUUID() },
      { ...base, invoiceVersion: base.invoiceVersion + 1 },
      { ...base, renderRevision: "typst:99:99:99" },
    ]) {
      await expect(ledger.publish(bad, uploadId, publication, sourcesOf(world))).resolves.toEqual(
        LOST,
      );
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    }
  });

  it("decides ownership before currentness when the clinic is ineligible and the lease is lost", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setClinicStatus(world.clinicId, "suspended");
    renamePatient(world.clinicId, world.patientId);

    const wrongToken = { ...publishJobOf(lease), leaseToken: randomUUID() };
    await expect(
      ledger.publish(
        wrongToken,
        uploadId,
        publication,
        sourcesOf(world, { rendererRevision: "other" }),
      ),
    ).resolves.toEqual(LOST);
  });

  it("answers lost_lease when the job is no longer running", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    await store.recordFailure(
      {
        clinicId: lease.clinicId,
        jobId: lease.jobId,
        attempt: lease.attempt,
        fence: lease.fence,
        leaseToken: lease.leaseToken,
      },
      "cancelled",
    );

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(LOST);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
  });

  it("answers own_success after a lost COMMIT acknowledgement and changes nothing on repeat", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const lostCommit = new DatabaseError({ code: "08006" });
    const wrapped = wrapWithLostCommitAck(app, lostCommit);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });

    await expect(
      flakyLedger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(OWN);
    expect(wrapped.thrown()).toBe(1);

    const artifacts = readArtifactRows(world.clinicId, jobId);
    const uploads = readUploadRows(world.clinicId, jobId);
    const job = readJob(world.clinicId, jobId);
    expect(artifacts).toHaveLength(1);
    expect(job.status).toBe("ready");

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(OWN);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual(artifacts);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(job);
  });

  it("rethrows the original DatabaseError raised before commit and writes nothing", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    installReadyWriteBlock("error");
    try {
      await expect(
        ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
      ).rejects.toBeInstanceOf(DatabaseError);
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    } finally {
      clearReadyWriteBlock();
    }
  });

  it("replays a committed publication as own_success even after sources become stale or ineligible", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(APPLIED);

    setClinicStatus(world.clinicId, "suspended");
    renamePatient(world.clinicId, world.patientId);

    await expect(
      ledger.publish(
        publishJobOf(lease),
        uploadId,
        publication,
        sourcesOf(world, { rendererRevision: "other" }),
      ),
    ).resolves.toEqual(OWN);
  });

  it("refuses a replay after committed publication when invoiceId, invoiceVersion or renderRevision differ", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const base = publishJobOf(lease);

    await expect(ledger.publish(base, uploadId, publication, sourcesOf(world))).resolves.toEqual(
      APPLIED,
    );
    const artifacts = readArtifactRows(world.clinicId, jobId);
    const uploads = readUploadRows(world.clinicId, jobId);
    const job = readJob(world.clinicId, jobId);

    for (const bad of [
      { ...base, invoiceId: randomUUID() },
      { ...base, invoiceVersion: base.invoiceVersion + 1 },
      { ...base, renderRevision: "typst:99:99:99" },
    ]) {
      await expect(ledger.publish(bad, uploadId, publication, sourcesOf(world))).resolves.toEqual(
        LOST,
      );
      expect(readArtifactRows(world.clinicId, jobId)).toEqual(artifacts);
      expect(readUploadRows(world.clinicId, jobId)).toEqual(uploads);
      expect(readJob(world.clinicId, jobId)).toEqual(job);
    }
  });

  it("answers own_success after a plain transport error on lost COMMIT reply", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const transportError = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:55439"), {
      code: "CONNECTION_CLOSED",
      errno: "CONNECTION_CLOSED",
      address: "127.0.0.1",
      port: 55439,
    });
    expect(transportError).not.toBeInstanceOf(DatabaseError);
    const wrapped = wrapWithLostCommitAck(app, transportError);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });

    await expect(
      flakyLedger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(OWN);
    expect(wrapped.thrown()).toBe(1);

    const artifacts = readArtifactRows(world.clinicId, jobId);
    const uploads = readUploadRows(world.clinicId, jobId);
    const job = readJob(world.clinicId, jobId);
    expect(artifacts).toHaveLength(1);
    expect(uploads[0]!.state).toBe("published");
    expect(job.status).toBe("ready");

    await expect(
      ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
    ).resolves.toEqual(OWN);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual(artifacts);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(uploads);
    expect(readJob(world.clinicId, jobId)).toEqual(job);
  });

  it("rethrows the exact plain transport error when nothing committed", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const transportError = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:55439"), {
      code: "CONNECTION_CLOSED",
      errno: "CONNECTION_CLOSED",
      address: "127.0.0.1",
      port: 55439,
    });
    expect(transportError).not.toBeInstanceOf(DatabaseError);
    const wrapped = wrapWithTransportErrorOnReject(app, transportError);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });
    installReadyWriteBlock("error");
    try {
      await expect(
        flakyLedger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
      ).rejects.toBe(transportError);
      expect(wrapped.thrown()).toBe(1);
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    } finally {
      clearReadyWriteBlock();
    }
  });

  it("returns lost_lease and writes nothing on a forced zero-row job ready update", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    installReadyWriteBlock("miss");
    try {
      await expect(
        ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world)),
      ).resolves.toEqual(LOST);
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    } finally {
      clearReadyWriteBlock();
    }
  });
});

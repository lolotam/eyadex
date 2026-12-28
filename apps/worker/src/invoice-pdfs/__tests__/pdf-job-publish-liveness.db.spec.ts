import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FieldCipher } from "@eyadex/secrets";

import {
  owner,
  q,
  readJob,
  readUploadRows,
  seedUploadRow,
  setLeaseWindow,
} from "./pdf-job-fixtures.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import {
  insertPublishJob,
  publishJobOf,
  seedPublishWorld,
  setClinicExpiryMs,
  setClinicStatus,
  sourcesOf,
  waitUntilDbClockAfter,
} from "./pdf-publish-fixtures.ts";
import { startInteractiveOwner, waitUntilAppBlockedOnLock } from "./pdf-lock-fixtures.ts";
import { LOST, createUploadLedger, resetUploadWorld } from "./pdf-job-upload-support.ts";

const { ledger, claim, close } = createUploadLedger();
const cipher = new FieldCipher(new Map([[3, randomBytes(32)]]), 3);
const publication = { cipher, plainLength: 4096 };

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

function readLeaseUntil(clinicId: string, jobId: string): string {
  return owner(
    `SELECT lease_until::text FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)}`,
  );
}

function isJobLeaseLive(clinicId: string, jobId: string): boolean {
  return (
    owner(
      `SELECT lease_until > clock_timestamp() FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)}`,
    ) === "t"
  );
}

function expectNothingWritten(clinicId: string, jobId: string): void {
  expect(readArtifactRows(clinicId, jobId)).toEqual([]);
  expect(readUploadRows(clinicId, jobId)[0]!.state).toBe("uploaded");
  expect(readJob(clinicId, jobId).status).toBe("running");
}

describe("PDF publication liveness across lock waits", () => {
  it("answers lost_lease when the lease expires while waiting on the upload row of an ineligible clinic", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setLeaseWindow(world.clinicId, jobId, 4, 10);
    setClinicStatus(world.clinicId, "suspended");
    const leaseUntil = readLeaseUntil(world.clinicId, jobId);

    const holder = startInteractiveOwner(
      `BEGIN; SELECT id FROM invoice_pdf_upload_attempts WHERE clinic_id=${q(world.clinicId)} AND id=${q(uploadId)} FOR UPDATE;`,
    );
    let publishPromise: Promise<unknown> | undefined;
    try {
      await holder.ready;
      publishPromise = ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world));
      void publishPromise.catch(() => undefined);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      expect(isJobLeaseLive(world.clinicId, jobId)).toBe(true);
      expect(await waitUntilDbClockAfter(leaseUntil)).toBe(true);
      holder.send("COMMIT;\n\\q\n");
      await holder.done;

      await expect(publishPromise).resolves.toEqual(LOST);
      expectNothingWritten(world.clinicId, jobId);
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      if (publishPromise !== undefined) await publishPromise.catch(() => undefined);
    }
  });

  it("answers lost_lease when the lease expires while waiting on the upload row of an eligible clinic", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setLeaseWindow(world.clinicId, jobId, 4, 10);
    const leaseUntil = readLeaseUntil(world.clinicId, jobId);

    const holder = startInteractiveOwner(
      `BEGIN; SELECT id FROM invoice_pdf_upload_attempts WHERE clinic_id=${q(world.clinicId)} AND id=${q(uploadId)} FOR UPDATE;`,
    );
    let publishPromise: Promise<unknown> | undefined;
    try {
      await holder.ready;
      publishPromise = ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world));
      void publishPromise.catch(() => undefined);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      expect(isJobLeaseLive(world.clinicId, jobId)).toBe(true);
      expect(await waitUntilDbClockAfter(leaseUntil)).toBe(true);
      holder.send("COMMIT;\n\\q\n");
      await holder.done;

      await expect(publishPromise).resolves.toEqual(LOST);
      expectNothingWritten(world.clinicId, jobId);
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      if (publishPromise !== undefined) await publishPromise.catch(() => undefined);
    }
  });

  it("answers lost_lease when the lease expires while the final write waits on the capacity row", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setLeaseWindow(world.clinicId, jobId, 4, 10);
    const leaseUntil = readLeaseUntil(world.clinicId, jobId);

    const holder = startInteractiveOwner(
      "BEGIN; SELECT admitted FROM invoice_pdf_capacity FOR UPDATE;",
    );
    let publishPromise: Promise<unknown> | undefined;
    try {
      await holder.ready;
      publishPromise = ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world));
      void publishPromise.catch(() => undefined);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      expect(isJobLeaseLive(world.clinicId, jobId)).toBe(true);
      expect(await waitUntilDbClockAfter(leaseUntil)).toBe(true);
      holder.send("COMMIT;\n\\q\n");
      await holder.done;

      await expect(publishPromise).resolves.toEqual(LOST);
      expectNothingWritten(world.clinicId, jobId);
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      if (publishPromise !== undefined) await publishPromise.catch(() => undefined);
    }
  });

  it("answers lost_lease rather than ineligible when both lease and subscription lapse during the capacity wait", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    setLeaseWindow(world.clinicId, jobId, 4, 10);
    const leaseUntil = readLeaseUntil(world.clinicId, jobId);
    const expiresAt = setClinicExpiryMs(world.clinicId, 4500);

    const holder = startInteractiveOwner(
      "BEGIN; SELECT admitted FROM invoice_pdf_capacity FOR UPDATE;",
    );
    let publishPromise: Promise<unknown> | undefined;
    try {
      await holder.ready;
      publishPromise = ledger.publish(publishJobOf(lease), uploadId, publication, sourcesOf(world));
      void publishPromise.catch(() => undefined);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);
      expect(isJobLeaseLive(world.clinicId, jobId)).toBe(true);
      expect(await waitUntilDbClockAfter(leaseUntil)).toBe(true);
      expect(await waitUntilDbClockAfter(expiresAt)).toBe(true);
      holder.send("COMMIT;\n\\q\n");
      await holder.done;

      await expect(publishPromise).resolves.toEqual(LOST);
      expectNothingWritten(world.clinicId, jobId);
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
      if (publishPromise !== undefined) await publishPromise.catch(() => undefined);
    }
  });
});

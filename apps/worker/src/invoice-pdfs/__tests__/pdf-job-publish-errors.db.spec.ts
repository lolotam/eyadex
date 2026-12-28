import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DatabaseError, type Database } from "@eyadex/db";
import { FieldCipher } from "@eyadex/secrets";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import { readJob, readUploadRows, seedUploadRow } from "./pdf-job-fixtures.ts";
import { readArtifactRows } from "./pdf-job-artifact-fixtures.ts";
import {
  insertPublishJob,
  publishJobOf,
  seedPublishWorld,
  sourcesOf,
  wrapWithLostCommitAck,
  wrapWithStartError,
  wrapWithTransportErrorOnReject,
} from "./pdf-publish-fixtures.ts";
import { OWN, createUploadLedger, resetUploadWorld } from "./pdf-job-upload-support.ts";
import { clearReadyWriteBlock, installReadyWriteBlock } from "./pdf-lock-fixtures.ts";

const { app, ledger, claim, close } = createUploadLedger();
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

function transportClosedError(): Error {
  return Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:55439"), {
    code: "CONNECTION_CLOSED",
    errno: "CONNECTION_CLOSED",
    address: "127.0.0.1",
    port: 55439,
  });
}

function wrapWithLostCommitAndFailedReread(
  source: Database,
  firstError: unknown,
  rereadError: unknown,
): { db: Database; calls: () => number } {
  let calls = 0;
  const db = new Proxy(source, {
    get(target, prop, receiver) {
      if (prop !== "withTenant") return Reflect.get(target, prop, receiver);
      return async <T>(clinicId: string, fn: Parameters<Database["withTenant"]>[1]): Promise<T> => {
        calls += 1;
        if (calls === 1) {
          await target.withTenant(clinicId, fn);
          throw firstError;
        }
        throw rereadError;
      };
    },
  });
  return { db, calls: () => calls };
}

describe("PDF publication transaction error boundaries", () => {
  it("answers own_success after a plain transport error on lost COMMIT reply", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const transportError = transportClosedError();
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

  it("rethrows the exact plain transport error when nothing committed without a second transaction", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const transportError = transportClosedError();
    expect(transportError).not.toBeInstanceOf(DatabaseError);
    const wrapped = wrapWithTransportErrorOnReject(app, transportError);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });
    installReadyWriteBlock("error");
    try {
      const failure = await flakyLedger
        .publish(publishJobOf(lease), uploadId, publication, sourcesOf(world))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PdfCauseError);
      expect((failure as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
      expect((failure as PdfCauseError).cause).toBe(transportError);
      expect(wrapped.thrown()).toBe(1);
      expect(wrapped.calls()).toBe(1);
      expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
      expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
      expect(readJob(world.clinicId, jobId).status).toBe("running");
    } finally {
      clearReadyWriteBlock();
    }
  });

  it("rethrows a start-deadline error before the body runs without a second transaction", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const startError = new Error(
      "could not start a database transaction in time: the connection could not be set up, or the pool stayed busy — the call fails instead of waiting without bound (ADR-0002)",
    );
    expect(startError).not.toBeInstanceOf(DatabaseError);
    const wrapped = wrapWithStartError(app, startError);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });

    const failure = await flakyLedger
      .publish(publishJobOf(lease), uploadId, publication, sourcesOf(world))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
    expect((failure as PdfCauseError).cause).toBe(startError);
    expect(wrapped.thrown()).toBe(1);
    expect(wrapped.calls()).toBe(1);
    expect(readArtifactRows(world.clinicId, jobId)).toEqual([]);
    expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("uploaded");
    expect(readJob(world.clinicId, jobId).status).toBe("running");
  });

  it("rethrows the original plain transport error when the reread fails after commit", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const original = transportClosedError();
    const rereadError = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:55440"), {
      code: "CONNECTION_CLOSED",
      errno: "CONNECTION_CLOSED",
      address: "127.0.0.1",
      port: 55440,
    });
    const wrapped = wrapWithLostCommitAndFailedReread(app, original, rereadError);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });

    const failure = await flakyLedger
      .publish(publishJobOf(lease), uploadId, publication, sourcesOf(world))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
    expect((failure as PdfCauseError).cause).toBe(original);
    expect(wrapped.calls()).toBe(2);
    expect(readArtifactRows(world.clinicId, jobId)).toHaveLength(1);
    expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("published");
    expect(readJob(world.clinicId, jobId).status).toBe("ready");
  });

  it("rethrows the original DatabaseError when the reread fails after commit", async () => {
    const world = seedPublishWorld();
    const jobId = insertPublishJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId, { state: "uploaded" });
    const original = new DatabaseError({ code: "08006" });
    const rereadError = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:55440"), {
      code: "CONNECTION_CLOSED",
      errno: "CONNECTION_CLOSED",
      address: "127.0.0.1",
      port: 55440,
    });
    const wrapped = wrapWithLostCommitAndFailedReread(app, original, rereadError);
    const flakyLedger = new PgPdfArtifactLedger(wrapped.db, { newId: randomUUID });

    const failure = await flakyLedger
      .publish(publishJobOf(lease), uploadId, publication, sourcesOf(world))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
    expect((failure as PdfCauseError).cause).toBe(original);
    expect(wrapped.calls()).toBe(2);
    expect(readArtifactRows(world.clinicId, jobId)).toHaveLength(1);
    expect(readUploadRows(world.clinicId, jobId)[0]!.state).toBe("published");
    expect(readJob(world.clinicId, jobId).status).toBe("ready");
  });
});

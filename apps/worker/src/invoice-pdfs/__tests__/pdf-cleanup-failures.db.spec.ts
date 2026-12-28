import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { cancelSyntheticActiveJobs, urls } from "./pdf-job-fixtures.ts";

let app: Database;

function failingDb(error: Error): Database {
  return new Proxy({} as Database, {
    get(_target, prop) {
      if (prop === "withTenant") {
        return async () => {
          throw error;
        };
      }
      return undefined;
    },
  });
}

function expectDbUnavailable(error: unknown, original: Error): void {
  expect(error).toBeInstanceOf(PdfCauseError);
  expect((error as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
  expect((error as PdfCauseError).cause).toBe(original);
}

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfExpiryStore and PgPdfCleanupStore failure wrapping", () => {
  it("wraps connection loss across every method of both adapters", async () => {
    const raw = new Error("synthetic connection loss");
    const db = failingDb(raw);
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const artifactId = randomUUID();
    const delays = { recheckMs: 60_000, reconcileMs: 60_000 };

    const expiry = new PgPdfExpiryStore(db);
    const cleanup = new PgPdfCleanupStore(db);

    const calls = [
      expiry.dueArtifacts(clinicId, 20),
      expiry.expire(clinicId, { jobId, uploadId, artifactId }),
      cleanup.dueJobs(clinicId, 20),
      cleanup.jobUploads(clinicId, jobId),
      cleanup.advanceUpload(clinicId, uploadId, delays),
      cleanup.finishDeletion(clinicId, uploadId),
      cleanup.rescheduleDeletion(clinicId, uploadId, 60_000),
      cleanup.settleJob(clinicId, jobId),
    ];

    for (const call of calls) {
      const failure = await call.catch((error: unknown) => error);
      expectDbUnavailable(failure, raw);
    }
  });

  it("lets TypeError and RangeError pass through unwrapped", async () => {
    const typeError = new TypeError("bad input");
    const rangeError = new RangeError("bad range");
    const clinicId = randomUUID();

    await expect(
      new PgPdfExpiryStore(failingDb(typeError)).dueArtifacts(clinicId, 20),
    ).rejects.toBe(typeError);
    await expect(new PgPdfCleanupStore(failingDb(rangeError)).dueJobs(clinicId, 20)).rejects.toBe(
      rangeError,
    );
  });

  it("wraps a real PostgreSQL invalid-uuid error as pdf_db_unavailable without leaking details in message", async () => {
    const clinicId = randomUUID();
    const badId = "not-a-uuid";
    const expiry = new PgPdfExpiryStore(app);

    const failure = await expiry
      .expire(clinicId, { jobId: badId, uploadId: randomUUID(), artifactId: randomUUID() })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PdfCauseError);
    const pdfError = failure as PdfCauseError;
    expect(pdfError.pdfCause).toBe("pdf_db_unavailable");
    expect(pdfError.message).toBe("pdf_db_unavailable");
    expect(String(pdfError)).toBe("PdfCauseError: pdf_db_unavailable");
    expect(pdfError.message).not.toContain(badId);
    expect(pdfError.message).not.toContain(clinicId);
    expect(pdfError.message).not.toMatch(/select|update|invoice_pdf/i);
    expect((pdfError.cause as { code?: string } | undefined)?.code).toBe("22P02");
  });
});

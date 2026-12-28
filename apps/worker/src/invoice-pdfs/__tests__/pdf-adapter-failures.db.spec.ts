import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";
import { FieldCipher } from "@eyadex/secrets";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import { PgPdfClinicEligibility } from "../persistence/pg-pdf-clinic-eligibility.ts";
import { PgPdfJobStore } from "../persistence/pg-pdf-job-store.ts";
import { PgPdfRenderInputs } from "../persistence/pg-pdf-render-inputs.ts";
import { cancelSyntheticActiveJobs, seedWorld, urls } from "./pdf-job-fixtures.ts";

let app: Database;
const ids = { newId: randomUUID };
const cipher = new FieldCipher(new Map([[1, randomBytes(32)]]), 1);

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
  app = createDatabase({ url: urls().app, role: "eyadex_app", ids, transactionTimeoutMs: 20_000 });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PDF adapter database failure wrapping (A5)", () => {
  it("wraps connection loss across every method of all four PostgreSQL adapters", async () => {
    const raw = new Error("synthetic connection loss");
    const db = failingDb(raw);
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const invoiceId = randomUUID();
    const fence = { clinicId, jobId, attempt: 1, fence: 1n, leaseToken: randomUUID() };
    const uploadFence = { clinicId, jobId, attempt: 1, fence: 1n };
    const publishJob = { ...fence, invoiceId, invoiceVersion: 1, renderRevision: "typst:1:1:1" };
    const sources = { patientId: randomUUID(), branchId: randomUUID(), rendererRevision: "typst" };

    const jobStore = new PgPdfJobStore(db, ids, "typst");
    const ledger = new PgPdfArtifactLedger(db, ids);
    const inputs = new PgPdfRenderInputs(db);
    const eligibility = new PgPdfClinicEligibility(db);

    const calls = [
      jobStore.claimNext(clinicId),
      jobStore.heartbeat(fence),
      jobStore.recordFailure(fence, "store_unavailable"),
      jobStore.supersede(fence),
      ledger.allocateUpload(fence),
      ledger.markUploaded(uploadFence, uploadId),
      ledger.markUnsent(uploadFence, uploadId),
      ledger.markUnknown(uploadFence, uploadId),
      ledger.publish(publishJob, uploadId, { cipher, plainLength: 10 }, sources),
      inputs.read(clinicId, invoiceId, 1, "typst:1:1:1"),
      eligibility.eligible(clinicId),
    ];

    for (const call of calls) {
      const failure = await call.catch((e: unknown) => e);
      expectDbUnavailable(failure, raw);
    }
  });

  it("lets TypeError and RangeError pass through unwrapped", async () => {
    const world = seedWorld();
    const inputs = new PgPdfRenderInputs(app);
    await expect(inputs.read(world.clinicId, world.invoiceId, 1, "bad")).rejects.toBeInstanceOf(
      TypeError,
    );

    const ledger = new PgPdfArtifactLedger(app, ids);
    await expect(
      ledger.publish(
        {
          clinicId: world.clinicId,
          jobId: randomUUID(),
          invoiceId: world.invoiceId,
          invoiceVersion: 1,
          renderRevision: "typst:1:1:1",
          attempt: 1,
          fence: 1n,
          leaseToken: randomUUID(),
        },
        randomUUID(),
        { cipher, plainLength: 0 },
        { patientId: randomUUID(), branchId: randomUUID(), rendererRevision: "typst" },
      ),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

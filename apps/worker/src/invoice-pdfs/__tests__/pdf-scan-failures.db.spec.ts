import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PgPdfProbeStore } from "../persistence/pg-pdf-probe.ts";
import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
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

describe("PgPdfScanStore and PgPdfProbeStore failure wrapping", () => {
  it("wraps connection loss across every method of both adapters", async () => {
    const raw = new Error("synthetic connection loss");
    const db = failingDb(raw);
    const clinicId = randomUUID();
    const jobId = randomUUID();

    const scans = new PgPdfScanStore(db);
    const probes = new PgPdfProbeStore(db);

    const calls = [
      scans.deletingDue(clinicId, 20),
      scans.stampedUnknowns(clinicId, 20),
      scans.orphanUploads(clinicId, 20),
      scans.retiredPublications(clinicId, 20),
      scans.expiredAllocations(clinicId, 20),
      scans.dueUnknowns(clinicId, 20),
      scans.markerlessJobs(clinicId, 20),
      scans.restoreMarker(clinicId, jobId),
      probes.overview(clinicId),
      probes.probe(clinicId),
    ];

    for (const call of calls) {
      expectDbUnavailable(await call.catch((e: unknown) => e), raw);
    }
  });

  it("lets TypeError and RangeError pass through unwrapped", async () => {
    const typeError = new TypeError("bad input");
    const rangeError = new RangeError("bad range");
    const clinicId = randomUUID();

    await expect(new PgPdfScanStore(failingDb(typeError)).deletingDue(clinicId, 20)).rejects.toBe(
      typeError,
    );
    await expect(new PgPdfProbeStore(failingDb(rangeError)).overview(clinicId)).rejects.toBe(
      rangeError,
    );
  });

  it("wraps a real PostgreSQL invalid-uuid error as pdf_db_unavailable without leaking details in message", async () => {
    const clinicId = randomUUID();
    const badId = "not-a-uuid";
    const scans = new PgPdfScanStore(app);

    const failure = await scans.restoreMarker(clinicId, badId).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PdfCauseError);
    const pdfError = failure as PdfCauseError;
    expect(pdfError.pdfCause).toBe("pdf_db_unavailable");
    expect(pdfError.message).toBe("pdf_db_unavailable");
    expect(String(pdfError)).toBe("PdfCauseError: pdf_db_unavailable");
    expect(pdfError.message).not.toContain(badId);
    expect(pdfError.message).not.toContain(clinicId);
    expect((pdfError.cause as { code?: string } | undefined)?.code).toBe("22P02");
  });
});

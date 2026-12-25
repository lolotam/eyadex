import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { seedReadyBundles } from "./pdf-bundle-batch-fixtures.ts";
import { cancelSyntheticActiveJobs, ownerJson, q, seedWorld, urls } from "./pdf-job-fixtures.ts";

let app: Database;
let expiry: PgPdfExpiryStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  expiry = new PgPdfExpiryStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfExpiryStore ordering tie-break (A9)", () => {
  it("orders dueArtifacts by ascending id when expires_at timestamps tie to the microsecond", async () => {
    const world = seedWorld();
    const fixedExpiry = "2026-01-01 00:00:00.123456+00";
    const jobIdsAsc = Array.from({ length: 8 }, () => randomUUID()).sort();
    const tiedIdsAsc = Array.from({ length: 8 }, () => randomUUID()).sort();
    const tiedIdsDesc = [...tiedIdsAsc].reverse();

    // Seed eight tied bundles in one transaction with descending artifact ids paired with
    // ascending job ids and ascending invoice_version, matching pdf-scan-order.db.spec.ts.
    // Two rows can flip to ascending ctid when non-HOT updates leave reusable line pointers;
    // eight rows in one batch prevent mid-batch vacuum and make a full reversal vanishingly rare
    // while keeping every job-driven plan (job_id, invoice_pdf_current_generation) reversed too.
    seedReadyBundles(
      world,
      tiedIdsDesc.map((artifactId, index) => ({
        jobId: jobIdsAsc[index]!,
        artifactId,
        expiresAt: fixedExpiry,
      })),
    );

    const tiedRows = ownerJson<{ id: string; expires_at: string }[]>(
      `SELECT id::text, expires_at::text FROM invoice_pdf_artifacts
        WHERE clinic_id=${q(world.clinicId)}
          AND expires_at=${q(fixedExpiry)}::timestamptz
        ORDER BY ctid`,
    );
    expect(tiedRows).toHaveLength(tiedIdsDesc.length);
    expect(new Set(tiedRows.map((row) => row.expires_at)).size).toBe(1);
    const physicalIds = tiedRows.map((row) => row.id);
    expect(
      physicalIds,
      "fixture seeded tied artifact rows in ascending id order, so this test cannot distinguish the a.id tie-break from physical order",
    ).not.toEqual(tiedIdsAsc);

    const due = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(due.map((candidate) => candidate.artifactId)).toEqual(tiedIdsAsc);
  });
});

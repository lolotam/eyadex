import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { seedReadyBundles } from "./pdf-bundle-batch-fixtures.ts";
import { readFullArtifact } from "./pdf-cleanup-fixtures.ts";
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
    const [smallerId, largerId] = [randomUUID(), randomUUID()].sort();
    const [smallerJobId, largerJobId] = [randomUUID(), randomUUID()].sort();

    // Pair the larger artifact id with the smaller job id in two separate calls so both heap
    // order (ctid) and any job-driven plan disagree with ascending artifact id order.
    const [larger] = seedReadyBundles(world, [
      { jobId: smallerJobId!, artifactId: largerId!, expiresAt: fixedExpiry },
    ]);
    const [smaller] = seedReadyBundles(world, [
      { jobId: largerJobId!, artifactId: smallerId!, expiresAt: fixedExpiry },
    ]);

    expect(readFullArtifact(world.clinicId, larger!.artifactId).expires_at).toBe(
      readFullArtifact(world.clinicId, smaller!.artifactId).expires_at,
    );
    const physicalIds = ownerJson<{ id: string }[]>(
      `SELECT id::text FROM invoice_pdf_artifacts
        WHERE clinic_id=${q(world.clinicId)}
          AND expires_at=${q(fixedExpiry)}::timestamptz
        ORDER BY ctid`,
    ).map((row) => row.id);
    expect(
      physicalIds,
      "fixture seeded tied artifact rows in ascending id order, so this test cannot distinguish the a.id tie-break from physical order",
    ).not.toEqual([smaller!.artifactId, larger!.artifactId]);

    const due = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(due.map((candidate) => candidate.artifactId)).toEqual([
      smaller!.artifactId,
      larger!.artifactId,
    ]);
  });
});

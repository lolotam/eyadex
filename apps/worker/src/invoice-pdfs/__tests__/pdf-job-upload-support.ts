import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import type {
  PdfUploadAllocationAnswer,
  ReusablePdfUploadState,
} from "../ports/pdf-artifact-ledger.ts";
import type { LeasedPdfJob, PdfJobFence } from "../ports/pdf-job-store.ts";
import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import { PgPdfJobStore } from "../persistence/pg-pdf-job-store.ts";
import { cancelSyntheticActiveJobs, urls, type UploadRow, type World } from "./pdf-job-fixtures.ts";
import { clearUploadDeadlineClose } from "./pdf-job-write-blocks.ts";

/**
 * The two upload database suites share one `eyadex_app` connection, the same claim helper and the
 * same reset, so a rule proved in one file cannot drift from the other.
 */
export function createUploadLedger() {
  const ids = { newId: randomUUID };
  const app: Database = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids,
    transactionTimeoutMs: 20_000,
  });
  const ledger = new PgPdfArtifactLedger(app, ids);
  const store = new PgPdfJobStore(app, ids, "typst");
  return {
    app,
    ledger,
    store,
    claim: async (world: World, jobId: string): Promise<LeasedPdfJob> => {
      const result = await store.claimNext(world.clinicId);
      expect(result.kind).toBe("claimed");
      if (result.kind !== "claimed") throw new Error("expected a claimed PDF job");
      expect(result.job.jobId).toBe(jobId);
      return result.job;
    },
    close: () => app.close(),
  };
}

/** A run that died mid-test can leave the deadline trigger or synthetic jobs behind. */
export function resetUploadWorld(): void {
  clearUploadDeadlineClose();
  cancelSyntheticActiveJobs();
}

export function fenceOf(job: LeasedPdfJob): PdfJobFence {
  const { clinicId, jobId, attempt, fence, leaseToken } = job;
  return { clinicId, jobId, attempt, fence, leaseToken };
}

export function allocated(answer: PdfUploadAllocationAnswer) {
  if (answer.kind === "lost_lease") throw new Error("expected an allocation");
  return answer;
}

export function expectedAllocation(row: UploadRow, state: ReusablePdfUploadState) {
  const uploadDeadlineAt = new Date(row.upload_deadline_at);
  return {
    kind: "own_success",
    uploadId: row.id,
    uploadDeadlineAt,
    uploadRemainingMs: expect.any(Number),
    state,
  };
}

export function expectUploadRemainingMs(
  remainingMs: number,
  row: UploadRow,
  dbRemainingMs: number,
): void {
  expect(Number.isInteger(remainingMs)).toBe(true);
  expect(remainingMs).toBeGreaterThanOrEqual(0);
  expect(remainingMs).toBeLessThanOrEqual(60_000);
  if (dbRemainingMs <= 0) {
    expect(remainingMs).toBe(0);
    expect(row.upload_deadline_at).toBeTruthy();
  } else {
    expect(remainingMs).toBeGreaterThan(0);
    expect(Math.abs(remainingMs - dbRemainingMs)).toBeLessThan(5_000);
  }
}

export const APPLIED = { kind: "applied" };
export const OWN = { kind: "own_success" };
export const LOST = { kind: "lost_lease" };

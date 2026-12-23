import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { insertJob, owner, q, readJob, retryWaitJob, seedWorld } from "./pdf-job-fixtures.ts";
import { admittedCount } from "./pdf-publish-fixtures.ts";
import {
  APPLIED,
  LOST,
  OWN,
  createUploadLedger,
  fenceOf,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";
import { clearRetryClockLagTrigger, installRetryClockLagTrigger } from "./pdf-lock-fixtures.ts";

const { store, claim, close } = createUploadLedger();

beforeEach(() => {
  clearRetryClockLagTrigger();
  resetUploadWorld();
});

afterAll(async () => {
  clearRetryClockLagTrigger();
  resetUploadWorld();
  await close();
});

function rewriteNextAttempt(clinicId: string, jobId: string, expr: string): void {
  owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_clock;
    UPDATE invoice_pdf_jobs SET next_attempt_at=${expr}
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_clock;
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
}

describe("PDF retry schedule window (#199)", () => {
  it("recognizes a committed 30s retry when clock trigger lags ~0.3s behind schedule expression", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const capacityBefore = admittedCount();
    installRetryClockLagTrigger(0.3);
    try {
      await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(
        APPLIED,
      );
      const after = readJob(world.clinicId, jobId);
      await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(OWN);
      expect(readJob(world.clinicId, jobId)).toEqual(after);
      expect(admittedCount()).toBe(capacityBefore);
    } finally {
      clearRetryClockLagTrigger();
    }
  });

  it("recognizes a committed 120s retry when clock trigger lags ~0.3s behind schedule expression", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const first = await claim(world, jobId);
    await expect(store.recordFailure(fenceOf(first), "store_unavailable")).resolves.toEqual(
      APPLIED,
    );
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    const capacityBefore = admittedCount();
    installRetryClockLagTrigger(0.3);
    try {
      await expect(store.recordFailure(fenceOf(second), "db_unavailable")).resolves.toEqual(
        APPLIED,
      );
      const after = readJob(world.clinicId, jobId);
      await expect(store.recordFailure(fenceOf(second), "db_unavailable")).resolves.toEqual(OWN);
      expect(readJob(world.clinicId, jobId)).toEqual(after);
      expect(admittedCount()).toBe(capacityBefore);
    } finally {
      clearRetryClockLagTrigger();
    }
  });

  it("accepts a schedule slightly earlier than updated_at + delay within the 1s window", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(
      APPLIED,
    );
    rewriteNextAttempt(world.clinicId, jobId, "updated_at + interval '29.5 seconds'");
    await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(OWN);
  });

  it.each([
    { name: "other tier (120s instead of 30s)", expr: "updated_at + interval '120 seconds'" },
    { name: "later than updated_at + 30s", expr: "updated_at + interval '30.05 seconds'" },
    { name: "shorter than updated_at + 29s", expr: "updated_at + interval '28.5 seconds'" },
  ])("rejects a persisted 30s retry schedule that is $name", async ({ expr }) => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(
      APPLIED,
    );
    rewriteNextAttempt(world.clinicId, jobId, expr);
    await expect(store.recordFailure(fenceOf(lease), "store_unavailable")).resolves.toEqual(LOST);
  });

  it("rejects the wrong tier (30s instead of 120s) on the second retry", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const first = await claim(world, jobId);
    await expect(store.recordFailure(fenceOf(first), "store_unavailable")).resolves.toEqual(
      APPLIED,
    );
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    await expect(store.recordFailure(fenceOf(second), "db_unavailable")).resolves.toEqual(APPLIED);
    rewriteNextAttempt(world.clinicId, jobId, "updated_at + interval '30 seconds'");
    await expect(store.recordFailure(fenceOf(second), "db_unavailable")).resolves.toEqual(LOST);
  });
});

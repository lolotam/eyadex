import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { PDF_UPLOAD_TRANSITIONS } from "../domain/pdf-publication.ts";
import type { ReusablePdfUploadState } from "../ports/pdf-artifact-ledger.ts";
import { PgPdfArtifactLedger } from "../persistence/pg-pdf-artifact-ledger.ts";
import {
  holdJobLock,
  insertJob,
  owner,
  q,
  readJob,
  readUploadRows,
  retryWaitJob,
  secondsFromDbNow,
  seedUploadRow,
  seedWorld,
  setLeaseWindow,
} from "./pdf-job-fixtures.ts";
import {
  APPLIED,
  LOST,
  allocated,
  createUploadLedger,
  expectUploadRemainingMs,
  expectedAllocation,
  fenceOf,
  resetUploadWorld,
} from "./pdf-job-upload-support.ts";
import {
  clearUploadDeadlineClose,
  installUploadDeadlineClose,
  uploadDeadlineCloseCount,
} from "./pdf-job-write-blocks.ts";

const { app, ledger, store, claim, close } = createUploadLedger();

beforeEach(resetUploadWorld);

afterAll(async () => {
  resetUploadWorld();
  await close();
});

const REUSE: Readonly<Record<string, "own_success" | "lost_lease">> = {
  allocated: "own_success",
  uploaded: "own_success",
  published: "own_success",
  unknown: "lost_lease",
  deleting: "lost_lease",
  deleted: "lost_lease",
};

describe("PDF upload allocation", () => {
  it("allocates a live attempt with the deterministic key and a database-clock window", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const answer = allocated(await ledger.allocateUpload(fenceOf(lease)));
    expect(answer.kind).toBe("applied");
    if (answer.kind !== "applied") throw new Error("expected a new allocation");
    expect(answer.state).toBe("allocated");
    const key = `clinic/${world.clinicId}/invoice-pdfs/${jobId}/${answer.uploadId}`;
    expect(answer.storageKey).toBe(key);
    const rows = readUploadRows(world.clinicId, jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: answer.uploadId,
      job_id: jobId,
      attempt: 1,
      fence: "1",
      state: "allocated",
      storage_key: answer.storageKey,
      writer_stopped_at: null,
      cleanup_due_at: null,
      deleted_at: null,
      terminal_at: null,
    });
    expect(new Date(rows[0]!.upload_deadline_at).getTime()).toBe(answer.uploadDeadlineAt.getTime());
    expect(Number.isInteger(answer.uploadRemainingMs)).toBe(true);
    expect(answer.uploadRemainingMs).toBeGreaterThan(0);
    expect(answer.uploadRemainingMs).toBeLessThanOrEqual(60_000);
    const dbRemainingMs = secondsFromDbNow(rows[0]!.upload_deadline_at) * 1000;
    expect(Math.abs(answer.uploadRemainingMs - dbRemainingMs)).toBeLessThan(5_000);
    expect(secondsFromDbNow(rows[0]!.upload_deadline_at)).toBeGreaterThan(55);
    expect(secondsFromDbNow(rows[0]!.upload_deadline_at)).toBeLessThan(65);
    const job = readJob(world.clinicId, jobId);
    expect(job).toMatchObject({ status: "running", attempt: 1, fence: "1" });
  });

  it("refuses a stale attempt, a stale fence, an expired lease and a job that is not running", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const first = await claim(world, jobId);
    await store.recordFailure(fenceOf(first), "store_unavailable");
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    const staleAttempt = { ...fenceOf(second), attempt: 1 };
    const staleFence = { ...fenceOf(second), fence: 1n };
    for (const stale of [staleAttempt, staleFence]) {
      await expect(ledger.allocateUpload(stale)).resolves.toEqual(LOST);
      expect(readUploadRows(world.clinicId, jobId)).toEqual([]);
    }
    setLeaseWindow(world.clinicId, jobId, -1, 30);
    await expect(ledger.allocateUpload(fenceOf(second))).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)).toEqual([]);
    const queued = insertJob(world);
    const notRunning = {
      clinicId: world.clinicId,
      jobId: queued,
      attempt: 1,
      fence: 1n,
      leaseToken: randomUUID(),
    };
    await expect(ledger.allocateUpload(notRunning)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, queued)).toEqual([]);
  });

  it("refuses a wrong lease token on both insert and live reuse paths", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const wrongToken = { ...fenceOf(lease), leaseToken: randomUUID() };
    await expect(ledger.allocateUpload(wrongToken)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)).toEqual([]);

    const first = allocated(await ledger.allocateUpload(fenceOf(lease)));
    expect(first.kind).toBe("applied");
    const persisted = readUploadRows(world.clinicId, jobId);
    await expect(ledger.allocateUpload(wrongToken)).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted);
    const liveReuse = await ledger.allocateUpload(fenceOf(lease));
    expect(liveReuse.kind).toBe("own_success");
  });

  it("acknowledges a live allocation without returning a second PUT key", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const first = allocated(await ledger.allocateUpload(fenceOf(lease)));
    expect(first.kind).toBe("applied");
    const persisted = readUploadRows(world.clinicId, jobId);
    const second = allocated(await ledger.allocateUpload(fenceOf(lease)));
    expect(second).not.toHaveProperty("storageKey");
    expect(second).toEqual(expectedAllocation(persisted[0]!, "allocated"));
    expectUploadRemainingMs(
      second.uploadRemainingMs,
      persisted[0]!,
      secondsFromDbNow(persisted[0]!.upload_deadline_at) * 1000,
    );
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted);
  });

  it.each(["superseded", "expired"] as const)(
    "refuses an open upload window when the job is %s",
    async (reason) => {
      const world = seedWorld();
      const jobId = insertJob(world);
      const lease = await claim(world, jobId);
      const first = allocated(await ledger.allocateUpload(fenceOf(lease)));
      const before = readUploadRows(world.clinicId, jobId);
      if (reason === "superseded") {
        owner(`UPDATE invoice_pdf_jobs SET status='superseded',clinic_slot=NULL,fence=fence+1,
          lease_token=NULL,lease_until=NULL,deadline_at=NULL,cleanup_due_at=clock_timestamp(),
          error_code='superseded' WHERE clinic_id=${q(world.clinicId)} AND id=${q(jobId)}`);
      } else {
        setLeaseWindow(world.clinicId, jobId, -1, 30);
      }
      await expect(ledger.allocateUpload(fenceOf(lease))).resolves.toEqual(LOST);
      expect(secondsFromDbNow(first.uploadDeadlineAt.toISOString())).toBeGreaterThan(0);
      expect(readUploadRows(world.clinicId, jobId)).toEqual(before);
    },
  );

  it("rechecks the job clock after waiting on a live allocation", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const first = allocated(await ledger.allocateUpload(fenceOf(lease)));
    setLeaseWindow(world.clinicId, jobId, 1, 1);
    const hold = holdJobLock(world.clinicId, jobId, 3);
    try {
      await hold.ready;
      await expect(ledger.allocateUpload(fenceOf(lease))).resolves.toEqual(LOST);
      expect(secondsFromDbNow(first.uploadDeadlineAt.toISOString())).toBeGreaterThan(0);
    } finally {
      hold.stop();
      await hold.done.catch(() => undefined);
    }
  });

  it("answers every upload state from the row that already exists", async () => {
    expect(Object.keys(REUSE).sort()).toEqual(Object.keys(PDF_UPLOAD_TRANSITIONS).sort());
    for (const [state, expected] of Object.entries(REUSE)) {
      const world = seedWorld();
      const jobId = insertJob(world);
      const lease = await claim(world, jobId);
      // `uploaded` and `published` stay reusable after their window closes; `allocated` does not.
      const passedWindow = state === "uploaded" || state === "published";
      seedUploadRow(
        world.clinicId,
        jobId,
        passedWindow ? { state, deadlineInSeconds: -5 } : { state },
      );
      const persisted = readUploadRows(world.clinicId, jobId);
      const answer = await ledger.allocateUpload(fenceOf(lease));
      const row = persisted[0]!;
      const wanted =
        expected === "own_success"
          ? expectedAllocation(row, state as ReusablePdfUploadState)
          : LOST;
      expect(answer).toEqual(wanted);
      if (answer.kind === "own_success") {
        expectUploadRemainingMs(
          answer.uploadRemainingMs,
          row,
          secondsFromDbNow(row.upload_deadline_at) * 1000,
        );
      }
      expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted);
    }
  });

  it("refuses a passed window and a row recorded under another fence", async () => {
    const world = seedWorld();
    const expired = insertJob(world);
    const expiredLease = await claim(world, expired);
    seedUploadRow(world.clinicId, expired, { deadlineInSeconds: -5 });
    const foreign = insertJob(world);
    const foreignLease = await claim(world, foreign);
    seedUploadRow(world.clinicId, foreign, { fence: 2 });
    const expiredRows = readUploadRows(world.clinicId, expired);
    const foreignRows = readUploadRows(world.clinicId, foreign);
    await expect(ledger.allocateUpload(fenceOf(expiredLease))).resolves.toEqual(LOST);
    await expect(ledger.allocateUpload(fenceOf(foreignLease))).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, expired)).toEqual(expiredRows);
    expect(readUploadRows(world.clinicId, foreign)).toEqual(foreignRows);
  });

  it("answers a miss and leaves no row when the guard rejects a closed deadline", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    installUploadDeadlineClose();
    try {
      await expect(ledger.allocateUpload(fenceOf(lease))).resolves.toEqual(LOST);
      // The job window was open, so a row reached the trigger and the guard rejected it.
      expect(uploadDeadlineCloseCount()).toBe(1);
      expect(readUploadRows(world.clinicId, jobId)).toEqual([]);
    } finally {
      clearUploadDeadlineClose();
    }
  });

  it("treats a unique violation as a miss and answers from the reread", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const first = await claim(world, jobId);
    const taken = seedUploadRow(world.clinicId, jobId, { attempt: 1 });
    await store.recordFailure(fenceOf(first), "store_unavailable");
    retryWaitJob(world.clinicId, jobId, { attempt: 1, retryCount: 1, inSeconds: 0 });
    const second = await claim(world, jobId);
    const persisted = readUploadRows(world.clinicId, jobId);
    const colliding = new PgPdfArtifactLedger(app, { newId: () => taken });
    await expect(colliding.allocateUpload(fenceOf(second))).resolves.toEqual(LOST);
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted);
  });

  it("lets one of two concurrent allocations insert and the other reuse it", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const other = new PgPdfArtifactLedger(app, { newId: randomUUID });
    const answers = await Promise.all([
      ledger.allocateUpload(fenceOf(lease)),
      other.allocateUpload(fenceOf(lease)),
    ]);
    expect(answers.map((answer) => answer.kind).sort()).toEqual(["applied", "own_success"]);
    const [a, b] = answers.map(allocated);
    expect(new Set([a?.uploadId, b?.uploadId]).size).toBe(1);
    expect(answers.filter((answer) => "storageKey" in answer)).toHaveLength(1);
    expect(readUploadRows(world.clinicId, jobId)).toHaveLength(1);
  });

  it("sees nothing and writes nothing across clinics", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    const lease = await claim(world, jobId);
    const uploadId = seedUploadRow(world.clinicId, jobId);
    const persisted = readUploadRows(world.clinicId, jobId);
    const foreign = { ...fenceOf(lease), clinicId: world.otherClinicId };
    await expect(ledger.allocateUpload(foreign)).resolves.toEqual({ kind: "lost_lease" });
    await expect(ledger.markUploaded(foreign, uploadId)).resolves.toEqual({ kind: "lost_lease" });
    await expect(ledger.markUnknown(foreign, uploadId)).resolves.toEqual({ kind: "lost_lease" });
    await expect(ledger.markUnsent(foreign, uploadId)).resolves.toEqual({ kind: "lost_lease" });
    expect(readUploadRows(world.clinicId, jobId)).toEqual(persisted);
  });
});

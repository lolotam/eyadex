import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
import { readFullJob, seedCleanupUpload } from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";
import {
  seedNonTerminalJob,
  seedTerminalJobWithId,
  type TerminalStatus,
} from "./pdf-scan-fixtures.ts";

let app: Database;
let scans: PgPdfScanStore;
let cleanup: PgPdfCleanupStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  scans = new PgPdfScanStore(app);
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfScanStore markerlessJobs and restoreMarker (A9)", () => {
  it("lists markerless terminal jobs with non-deleted evidence across all four terminal statuses and excludes neighbours", async () => {
    const world = seedWorld();
    const expected: string[] = [];
    const statuses: readonly TerminalStatus[] = ["failed", "cancelled", "superseded", "expired"];
    for (const status of statuses) {
      const jobId = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), status, {
        cleanupDueAt: null,
      });
      seedCleanupUpload(world.clinicId, jobId, {
        state: "unknown",
        writerStopped: false,
        cleanupDueInSeconds: 600,
      });
      expected.push(jobId);
    }

    const allDeleted = seedTerminalJobWithId(
      world.clinicId,
      world.invoiceId,
      randomUUID(),
      "failed",
      {
        cleanupDueAt: null,
      },
    );
    seedCleanupUpload(world.clinicId, allDeleted, { state: "deleted", writerStopped: true });

    const alreadyMarked = seedTerminalJobWithId(
      world.clinicId,
      world.invoiceId,
      randomUUID(),
      "failed",
      {
        cleanupDueInSeconds: -10,
      },
    );
    seedCleanupUpload(world.clinicId, alreadyMarked, { state: "unknown", writerStopped: false });

    const retryJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "retry_wait");
    seedCleanupUpload(world.clinicId, retryJob, { state: "unknown", writerStopped: false });

    const readyJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "ready");
    seedCleanupUpload(world.clinicId, readyJob, { state: "unknown", writerStopped: false });

    expect(await scans.markerlessJobs(world.clinicId, PDF_SWEEP_PAGE)).toEqual(expected.sort());
  });

  it("orders markerlessJobs by ascending id when inserted in descending order", async () => {
    const world = seedWorld();
    const largerId = "00000000-0000-4000-8000-0000000000ff";
    const smallerId = "00000000-0000-4000-8000-000000000001";
    for (const id of [largerId, smallerId]) {
      seedTerminalJobWithId(world.clinicId, world.invoiceId, id, "failed", { cleanupDueAt: null });
      seedCleanupUpload(world.clinicId, id, { state: "unknown", writerStopped: false });
    }
    expect(await scans.markerlessJobs(world.clinicId, PDF_SWEEP_PAGE)).toEqual([
      smallerId,
      largerId,
    ]);
  });

  it("orders markerlessJobs by ascending id and caps at 20 rows", async () => {
    const world = seedWorld();
    const [smallerId, largerId] = [randomUUID(), randomUUID()].sort();
    const ids = [largerId!, smallerId!];
    for (const id of ids) {
      seedTerminalJobWithId(world.clinicId, world.invoiceId, id, "failed", { cleanupDueAt: null });
      seedCleanupUpload(world.clinicId, id, { state: "unknown", writerStopped: false });
    }
    expect(await scans.markerlessJobs(world.clinicId, PDF_SWEEP_PAGE)).toEqual([
      smallerId,
      largerId,
    ]);

    for (let i = 0; i < 20; i += 1) {
      const id = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), "failed", {
        cleanupDueAt: null,
      });
      seedCleanupUpload(world.clinicId, id, { state: "unknown", writerStopped: false });
    }
    expect(await scans.markerlessJobs(world.clinicId, PDF_SWEEP_PAGE)).toHaveLength(20);
  });

  it("restores a marker once, moves updated_at, and refuses repeat, missing, non-terminal, marked, all-deleted and foreign jobs", async () => {
    const world = seedWorld();
    const target = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), "failed", {
      cleanupDueAt: null,
    });
    seedCleanupUpload(world.clinicId, target, {
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: 600,
    });
    const beforeTarget = readFullJob(world.clinicId, target);

    expect(await scans.restoreMarker(world.clinicId, target)).toBe("restored");
    const afterRestore = readFullJob(world.clinicId, target);
    expect(afterRestore.cleanup_due_at).not.toBeNull();
    expect(Math.abs(secondsFromDbNow(afterRestore.cleanup_due_at!))).toBeLessThan(10);
    expect(afterRestore.updated_at).not.toBe(beforeTarget.updated_at);

    expect(await scans.restoreMarker(world.clinicId, target)).toBe("gone");
    expect(readFullJob(world.clinicId, target)).toEqual(afterRestore);

    expect(await cleanup.settleJob(world.clinicId, target)).toEqual({
      kind: "settled",
      marker: "moved",
      uploads: 1,
      deleted: 0,
    });
    expect(secondsFromDbNow(readFullJob(world.clinicId, target).cleanup_due_at!)).toBeGreaterThan(
      580,
    );

    const allDeleted = seedTerminalJobWithId(
      world.clinicId,
      world.invoiceId,
      randomUUID(),
      "failed",
      {
        cleanupDueAt: null,
      },
    );
    seedCleanupUpload(world.clinicId, allDeleted, { state: "deleted", writerStopped: true });
    const beforeAllDeleted = readFullJob(world.clinicId, allDeleted);
    expect(await scans.restoreMarker(world.clinicId, allDeleted)).toBe("gone");
    expect(readFullJob(world.clinicId, allDeleted)).toEqual(beforeAllDeleted);

    const readyJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "ready");
    seedCleanupUpload(world.clinicId, readyJob, { state: "unknown", writerStopped: false });
    expect(await scans.restoreMarker(world.clinicId, readyJob)).toBe("gone");
    expect(await scans.restoreMarker(world.clinicId, randomUUID())).toBe("gone");

    const foreign = seedTerminalJobWithId(
      world.otherClinicId,
      world.otherInvoiceId,
      randomUUID(),
      "failed",
      { cleanupDueAt: null },
    );
    seedCleanupUpload(world.otherClinicId, foreign, { state: "unknown", writerStopped: false });
    const beforeForeign = readFullJob(world.otherClinicId, foreign);
    expect(await scans.restoreMarker(world.clinicId, foreign)).toBe("gone");
    expect(readFullJob(world.otherClinicId, foreign)).toEqual(beforeForeign);
  });

  it("clears a restored job's marker after its sole upload is deleted", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), "failed", {
      cleanupDueAt: null,
    });
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      state: "uploaded",
      writerStopped: true,
    });

    expect(await scans.restoreMarker(world.clinicId, jobId)).toBe("restored");
    await cleanup.advanceUpload(world.clinicId, uploadId, {
      recheckMs: 60_000,
      reconcileMs: 60_000,
    });
    expect(await cleanup.finishDeletion(world.clinicId, uploadId)).toBe("applied");
    expect(await cleanup.settleJob(world.clinicId, jobId)).toEqual({
      kind: "settled",
      marker: "cleared",
      uploads: 1,
      deleted: 1,
    });
    expect(readFullJob(world.clinicId, jobId).cleanup_due_at).toBeNull();
  });

  it("restoreMarker answers restored for every terminal job status", async () => {
    const statuses: readonly TerminalStatus[] = ["failed", "cancelled", "superseded", "expired"];
    for (const status of statuses) {
      const world = seedWorld();
      const jobId = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), status, {
        cleanupDueAt: null,
      });
      seedCleanupUpload(world.clinicId, jobId, {
        state: "unknown",
        writerStopped: false,
      });
      expect(await scans.restoreMarker(world.clinicId, jobId)).toBe("restored");
      expect(readFullJob(world.clinicId, jobId).cleanup_due_at).not.toBeNull();
    }
  });

  it("markerlessJobs never lists another clinic's markerless terminal job", async () => {
    const world = seedWorld();
    const foreignJob = seedTerminalJobWithId(
      world.otherClinicId,
      world.otherInvoiceId,
      randomUUID(),
      "failed",
      { cleanupDueAt: null },
    );
    seedCleanupUpload(world.otherClinicId, foreignJob, {
      state: "unknown",
      writerStopped: false,
    });
    const before = readFullJob(world.otherClinicId, foreignJob);

    expect(await scans.markerlessJobs(world.clinicId, PDF_SWEEP_PAGE)).toEqual([]);
    expect(readFullJob(world.otherClinicId, foreignJob)).toEqual(before);
  });

  it("two concurrent restoreMarker calls on one markerless job yield one restored and one gone", async () => {
    const world = seedWorld();
    const jobId = seedTerminalJobWithId(world.clinicId, world.invoiceId, randomUUID(), "failed", {
      cleanupDueAt: null,
    });
    seedCleanupUpload(world.clinicId, jobId, {
      state: "unknown",
      writerStopped: false,
    });

    const results = await Promise.all([
      scans.restoreMarker(world.clinicId, jobId),
      scans.restoreMarker(world.clinicId, jobId),
    ]);
    expect(results.sort()).toEqual(["gone", "restored"]);
    expect(readFullJob(world.clinicId, jobId).cleanup_due_at).not.toBeNull();
  });
});

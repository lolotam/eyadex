import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
import { createPdfEvidenceScan } from "../scan-pdf-evidence.ts";
import { createPdfEvidenceSweep } from "../sweep-pdf-evidence.ts";
import {
  makeFakeBlobs,
  readFullArtifact,
  readFullJob,
  readFullUpload,
  seedCleanupArtifact,
  seedCleanupUpload,
  seedReadyBundle,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";
import {
  seedNonTerminalJob,
  seedTerminalJobWithId,
  seedUploadAndArtifact,
} from "./pdf-scan-fixtures.ts";

let app: Database;
let scans: PgPdfScanStore;
let cleanup: PgPdfCleanupStore;
let expiry: PgPdfExpiryStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  scans = new PgPdfScanStore(app);
  cleanup = new PgPdfCleanupStore(app);
  expiry = new PgPdfExpiryStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("full scan against real PostgreSQL stores (A9)", () => {
  it("handles mixed non-terminal and markerless evidence, leaves live and foreign rows untouched, and repeats as zeros", async () => {
    const world = seedWorld();

    // 1. Interrupted deleting row on a retry_wait job (object still present)
    const retryJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "retry_wait");
    const deletingUpload = seedUploadAndArtifact(world.clinicId, retryJob, {
      attempt: 1,
      state: "deleting",
      writerStopped: true,
      cleanupDueInSeconds: -10,
    });
    const deletingKey = `clinic/${world.clinicId}/invoice-pdfs/${retryJob}/${deletingUpload}`;

    // 2. Stamped unknown on a ready job that also has a newer published upload + ready artifact
    const readyJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "ready");
    const staleUnknown = seedCleanupUpload(world.clinicId, readyJob, {
      attempt: 1,
      state: "unknown",
      writerStopped: true,
      cleanupDueInSeconds: -10,
    });
    const staleUnknownKey = `clinic/${world.clinicId}/invoice-pdfs/${readyJob}/${staleUnknown}`;
    const livePublished = seedCleanupUpload(world.clinicId, readyJob, {
      attempt: 2,
      state: "published",
      writerStopped: true,
    });
    const { artifactId: liveArtifactId } = seedCleanupArtifact(
      world.clinicId,
      readyJob,
      livePublished,
      { state: "ready" },
    );
    const liveKey = `clinic/${world.clinicId}/invoice-pdfs/${readyJob}/${livePublished}`;

    // 3. Orphan uploaded row on an older attempt of a running job (+ live attempt & stamped allocated)
    const runningJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "running", {
      attempt: 2,
      fence: 2,
    });
    const orphanUpload = seedCleanupUpload(world.clinicId, runningJob, {
      attempt: 1,
      fence: 1,
      state: "uploaded",
      writerStopped: true,
    });
    const orphanKey = `clinic/${world.clinicId}/invoice-pdfs/${runningJob}/${orphanUpload}`;
    const liveAttempt = seedCleanupUpload(world.clinicId, runningJob, {
      attempt: 2,
      fence: 2,
      state: "uploaded",
      writerStopped: true,
    });
    const stampedAlloc = seedCleanupUpload(world.clinicId, runningJob, {
      attempt: 3,
      fence: 3,
      state: "allocated",
      writerStopped: true,
      deadlineInSeconds: -10,
    });

    // 4. Expired allocated and unstamped unknown on retry_wait job
    const expiredAlloc = seedCleanupUpload(world.clinicId, retryJob, {
      attempt: 2,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -10,
    });
    const dueUnknown = seedCleanupUpload(world.clinicId, retryJob, {
      attempt: 3,
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -10,
    });

    // 5. Markerless terminal job owning an unstamped unknown row
    const markerlessJob = seedTerminalJobWithId(
      world.clinicId,
      world.invoiceId,
      randomUUID(),
      "failed",
      { cleanupDueAt: null },
    );
    const markerlessUpload = seedCleanupUpload(world.clinicId, markerlessJob, {
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -10,
    });

    // Another clinic's rows and object must remain untouched.
    const foreign = seedReadyBundle(world, {
      otherClinic: true,
      jobStatus: "ready",
      expiresInSeconds: 3600,
    });
    const foreignBeforeJob = readFullJob(world.otherClinicId, foreign.jobId);
    const foreignBeforeUpload = readFullUpload(world.otherClinicId, foreign.uploadId);
    const foreignBeforeArtifact = readFullArtifact(world.otherClinicId, foreign.artifactId);

    const beforeLivePublished = readFullUpload(world.clinicId, livePublished);
    const beforeLiveArtifact = readFullArtifact(world.clinicId, liveArtifactId);
    const beforeLiveAttempt = readFullUpload(world.clinicId, liveAttempt);
    const beforeStampedAlloc = readFullUpload(world.clinicId, stampedAlloc);

    const blobs = makeFakeBlobs([
      deletingKey,
      staleUnknownKey,
      liveKey,
      orphanKey,
      foreign.storageKey,
    ]);

    // PR 1 sweep must not touch any of the non-terminal rows.
    const sweepReport = await createPdfEvidenceSweep({ expiry, cleanup, blobs }).sweep(
      world.clinicId,
      new AbortController().signal,
    );
    expect(sweepReport).toEqual({
      expired: 0,
      anomalies: 0,
      jobsVisited: 0,
      deleted: 0,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 0,
      markersCleared: 0,
      markersMoved: 0,
    });
    expect(blobs.objects.has(deletingKey)).toBe(true);
    expect(blobs.objects.has(staleUnknownKey)).toBe(true);
    expect(blobs.objects.has(orphanKey)).toBe(true);

    const report = await createPdfEvidenceScan({
      cleanup,
      scans,
      blobs,
      recheckMs: 90_000,
      reconcileMs: 30_000,
    }).scan(world.clinicId, new AbortController().signal);

    expect(report).toEqual({
      found: 5,
      jobsVisited: 1,
      anomalies: 0,
      deleted: 3,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 3,
      markersCleared: 0,
      markersMoved: 1,
      markersRestored: 1,
    });

    expect(blobs.objects.has(deletingKey)).toBe(false);
    expect(blobs.objects.has(staleUnknownKey)).toBe(false);
    expect(blobs.objects.has(orphanKey)).toBe(false);
    expect(blobs.objects.has(liveKey)).toBe(true);
    expect(blobs.objects.has(foreign.storageKey)).toBe(true);

    expect(readFullUpload(world.clinicId, deletingUpload).state).toBe("deleted");
    expect(readFullUpload(world.clinicId, staleUnknown).state).toBe("deleted");
    expect(readFullUpload(world.clinicId, orphanUpload).state).toBe("deleted");

    for (const id of [expiredAlloc, dueUnknown, markerlessUpload]) {
      const row = readFullUpload(world.clinicId, id);
      expect(secondsFromDbNow(row.cleanup_due_at!)).toBeGreaterThan(80);
      expect(secondsFromDbNow(row.cleanup_due_at!)).toBeLessThan(100);
    }
    expect(readFullJob(world.clinicId, markerlessJob).cleanup_due_at).toBe(
      readFullUpload(world.clinicId, markerlessUpload).cleanup_due_at,
    );

    expect(readFullUpload(world.clinicId, livePublished)).toEqual(beforeLivePublished);
    expect(readFullArtifact(world.clinicId, liveArtifactId)).toEqual(beforeLiveArtifact);
    expect(readFullUpload(world.clinicId, liveAttempt)).toEqual(beforeLiveAttempt);
    expect(readFullUpload(world.clinicId, stampedAlloc)).toEqual(beforeStampedAlloc);

    expect(readFullJob(world.otherClinicId, foreign.jobId)).toEqual(foreignBeforeJob);
    expect(readFullUpload(world.otherClinicId, foreign.uploadId)).toEqual(foreignBeforeUpload);
    expect(readFullArtifact(world.otherClinicId, foreign.artifactId)).toEqual(
      foreignBeforeArtifact,
    );

    const second = await createPdfEvidenceScan({ cleanup, scans, blobs }).scan(
      world.clinicId,
      new AbortController().signal,
    );
    expect(second).toEqual({
      found: 0,
      jobsVisited: 0,
      anomalies: 0,
      deleted: 0,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 0,
      markersCleared: 0,
      markersMoved: 0,
      markersRestored: 0,
    });
  });
});

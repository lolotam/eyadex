import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import {
  readFullArtifact,
  readFullJob,
  readFullUpload,
  seedCleanupUpload,
  seedReadyBundle,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  expireJob,
  insertJob,
  retryWaitJob,
  secondsFromDbNow,
  seedWorld,
  setLeaseWindow,
  urls,
} from "./pdf-job-fixtures.ts";

let app: Database;
let cleanup: PgPdfCleanupStore;
const DELAYS = { recheckMs: 120_000, reconcileMs: 45_000 };

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

function runningAtAttemptTwo(world: ReturnType<typeof seedWorld>): string {
  const jobId = insertJob(world);
  expireJob(world.clinicId, jobId, 2, 1);
  setLeaseWindow(world.clinicId, jobId, 30, 30);
  return jobId;
}

describe("PgPdfCleanupStore.advanceUpload on live and non-terminal jobs (A9)", () => {
  it("leaves a live allocated attempt untouched even after its upload deadline passed", async () => {
    const world = seedWorld();
    const jobId = runningAtAttemptTwo(world);
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      fence: 2,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -5,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    expect(await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS)).toEqual({
      kind: "left",
      reason: "live",
    });
    expect(readFullUpload(world.clinicId, uploadId)).toEqual(before);
  });

  it("leaves a live unstamped unknown attempt untouched even when due", async () => {
    const world = seedWorld();
    const jobId = runningAtAttemptTwo(world);
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      fence: 2,
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -5,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    expect(await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS)).toEqual({
      kind: "left",
      reason: "live",
    });
    expect(readFullUpload(world.clinicId, uploadId)).toEqual(before);
  });

  it("leaves a live stamped uploaded attempt untouched", async () => {
    const world = seedWorld();
    const jobId = runningAtAttemptTwo(world);
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      fence: 2,
      state: "uploaded",
      writerStopped: true,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    expect(await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS)).toEqual({
      kind: "left",
      reason: "live",
    });
    expect(readFullUpload(world.clinicId, uploadId)).toEqual(before);
  });

  it("marks an older unstamped unknown attempt unproven while a newer attempt is running", async () => {
    const world = seedWorld();
    const jobId = runningAtAttemptTwo(world);
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      fence: 1,
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -5,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    expect(await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS)).toEqual({
      kind: "unproven",
    });
    const after = readFullUpload(world.clinicId, uploadId);
    expect(after.state).toBe("unknown");
    expect(secondsFromDbNow(after.cleanup_due_at!)).toBeGreaterThan(110);
    expect({
      ...after,
      cleanup_due_at: before.cleanup_due_at,
      updated_at: before.updated_at,
    }).toEqual(before);
  });

  it("marks an older allocated attempt with a passed deadline unproven while a newer attempt is running", async () => {
    const world = seedWorld();
    const jobId = runningAtAttemptTwo(world);
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 1,
      fence: 1,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -5,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    expect(await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS)).toEqual({
      kind: "unproven",
    });
    const after = readFullUpload(world.clinicId, uploadId);
    expect(after.state).toBe("allocated");
    expect(secondsFromDbNow(after.cleanup_due_at!)).toBeGreaterThan(110);
    expect({
      ...after,
      cleanup_due_at: before.cleanup_due_at,
      updated_at: before.updated_at,
    }).toEqual(before);
  });

  it("marks an allocated attempt matching a retry_wait job unproven because the job is not running", async () => {
    const world = seedWorld();
    const jobId = insertJob(world);
    retryWaitJob(world.clinicId, jobId, { attempt: 2, retryCount: 1, inSeconds: 3600 });
    const uploadId = seedCleanupUpload(world.clinicId, jobId, {
      attempt: 2,
      fence: 2,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -5,
    });
    const before = readFullUpload(world.clinicId, uploadId);

    expect(await cleanup.advanceUpload(world.clinicId, uploadId, DELAYS)).toEqual({
      kind: "unproven",
    });
    const after = readFullUpload(world.clinicId, uploadId);
    expect(after.state).toBe("allocated");
    expect(secondsFromDbNow(after.cleanup_due_at!)).toBeGreaterThan(110);
    expect({
      ...after,
      cleanup_due_at: before.cleanup_due_at,
      updated_at: before.updated_at,
    }).toEqual(before);
  });

  it("leaves a published upload behind a ready artifact of a ready job untouched", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world);
    const beforeJob = readFullJob(world.clinicId, bundle.jobId);
    const beforeUpload = readFullUpload(world.clinicId, bundle.uploadId);
    const beforeArtifact = readFullArtifact(world.clinicId, bundle.artifactId);

    expect(await cleanup.advanceUpload(world.clinicId, bundle.uploadId, DELAYS)).toEqual({
      kind: "left",
      reason: "live_artifact",
    });
    expect(readFullJob(world.clinicId, bundle.jobId)).toEqual(beforeJob);
    expect(readFullUpload(world.clinicId, bundle.uploadId)).toEqual(beforeUpload);
    expect(readFullArtifact(world.clinicId, bundle.artifactId)).toEqual(beforeArtifact);
  });
});

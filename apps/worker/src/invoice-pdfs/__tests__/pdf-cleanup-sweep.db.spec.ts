import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { createPdfEvidenceSweep } from "../sweep-pdf-evidence.ts";
import {
  makeFakeBlobs,
  readFullArtifact,
  readFullJob,
  readFullUpload,
  seedCleanupUpload,
  seedReadyBundle,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";

let app: Database;
let expiry: PgPdfExpiryStore;
let cleanup: PgPdfCleanupStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  expiry = new PgPdfExpiryStore(app);
  cleanup = new PgPdfCleanupStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("full sweep against real PostgreSQL stores (A9)", () => {
  it("expires, deletes, clears markers, reschedules unproven work, repeats as zeros and leaves another clinic untouched", async () => {
    const world = seedWorld();

    // 1. Due ready artifact
    const dueBundle = seedReadyBundle(world, { expiresInSeconds: -60 });

    // 2. Failed job with an unsent (stamped unknown) upload
    const unsentJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -50,
    });
    const unsentUpload = seedCleanupUpload(world.clinicId, unsentJob, {
      state: "unknown",
      writerStopped: true,
      cleanupDueInSeconds: -50,
    });
    const unsentKey = `clinic/${world.clinicId}/invoice-pdfs/${unsentJob}/${unsentUpload}`;

    // 3. Cancelled job with no upload
    const emptyJob = seedTerminalJob(world.clinicId, world.invoiceId, "cancelled", {
      cleanupDueInSeconds: -40,
    });

    // 4. Superseded job owning a ready artifact
    const supersededBundle = seedReadyBundle(world, {
      jobStatus: "superseded",
      cleanupDueInSeconds: -30,
    });

    // 5. Failed job with an unstamped unknown row (unproven)
    const unprovenJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed", {
      cleanupDueInSeconds: -20,
    });
    const unprovenUpload = seedCleanupUpload(world.clinicId, unprovenJob, {
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -20,
    });
    const unprovenKey = `clinic/${world.clinicId}/invoice-pdfs/${unprovenJob}/${unprovenUpload}`;

    // Another clinic's due artifact and object must remain untouched.
    const foreignBundle = seedReadyBundle(world, { otherClinic: true, expiresInSeconds: -60 });
    const beforeForeignJob = readFullJob(world.otherClinicId, foreignBundle.jobId);
    const beforeForeignArtifact = readFullArtifact(world.otherClinicId, foreignBundle.artifactId);

    const blobs = makeFakeBlobs([
      dueBundle.storageKey,
      unsentKey,
      supersededBundle.storageKey,
      unprovenKey,
      foreignBundle.storageKey,
    ]);

    const { sweep } = createPdfEvidenceSweep({ expiry, cleanup, blobs });
    const first = await sweep(world.clinicId, new AbortController().signal);

    expect(first).toEqual({
      expired: 1,
      anomalies: 0,
      jobsVisited: 5,
      deleted: 3,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 1,
      markersCleared: 4,
      markersMoved: 1,
    });

    expect(blobs.objects.has(dueBundle.storageKey)).toBe(false);
    expect(blobs.objects.has(unsentKey)).toBe(false);
    expect(blobs.objects.has(supersededBundle.storageKey)).toBe(false);
    expect(blobs.objects.has(unprovenKey)).toBe(true);
    expect(blobs.objects.has(foreignBundle.storageKey)).toBe(true);

    expect(readFullUpload(world.clinicId, dueBundle.uploadId).state).toBe("deleted");
    expect(readFullArtifact(world.clinicId, dueBundle.artifactId).state).toBe("deleted");
    expect(readFullUpload(world.clinicId, unsentUpload).state).toBe("deleted");
    expect(readFullJob(world.clinicId, emptyJob).cleanup_due_at).toBeNull();
    expect(readFullUpload(world.clinicId, supersededBundle.uploadId).state).toBe("deleted");
    expect(readFullArtifact(world.clinicId, supersededBundle.artifactId).state).toBe("deleted");

    expect(readFullUpload(world.clinicId, unprovenUpload).state).toBe("unknown");
    expect(
      secondsFromDbNow(readFullJob(world.clinicId, unprovenJob).cleanup_due_at!),
    ).toBeGreaterThan(3500);

    // Second sweep reports all zeros.
    const second = await sweep(world.clinicId, new AbortController().signal);
    expect(second).toEqual({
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

    // Foreign clinic is byte-for-byte unchanged.
    expect(readFullJob(world.otherClinicId, foreignBundle.jobId)).toEqual(beforeForeignJob);
    expect(readFullArtifact(world.otherClinicId, foreignBundle.artifactId)).toEqual(
      beforeForeignArtifact,
    );
  });
});

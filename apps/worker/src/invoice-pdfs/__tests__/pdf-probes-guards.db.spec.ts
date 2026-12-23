import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfProbeStore } from "../persistence/pg-pdf-probe.ts";
import { seedCleanupUpload, seedTerminalJob } from "./pdf-cleanup-fixtures.ts";
import { cancelSyntheticActiveJobs, seedWorld, urls } from "./pdf-job-fixtures.ts";
import { seedNonTerminalJob, seedUploadAndArtifact } from "./pdf-scan-fixtures.ts";

let app: Database;
let probes: PgPdfProbeStore;

beforeAll(() => {
  app = createDatabase({
    url: urls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    transactionTimeoutMs: 20_000,
  });
  probes = new PgPdfProbeStore(app);
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  cancelSyntheticActiveJobs();
  await app.close();
});

describe("PgPdfProbeStore boundaries against the cleanup rule", () => {
  it("counts a ready job whose only artifact is expired in readyJobWithoutArtifact", async () => {
    const world = seedWorld();
    const readyJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "ready");
    seedUploadAndArtifact(world.clinicId, readyJob, {
      attempt: 1,
      state: "published",
      writerStopped: true,
      artifactState: "expired",
    });

    expect(await probes.probe(world.clinicId)).toEqual({
      readyJobWithoutArtifact: 1,
      inconsistentUploads: 0,
    });
  });

  it("does not count a live unstamped uploaded attempt on a running job as inconsistent", async () => {
    const world = seedWorld();
    const runningJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "running", {
      attempt: 2,
      fence: 2,
    });
    seedCleanupUpload(world.clinicId, runningJob, {
      attempt: 2,
      fence: 2,
      state: "uploaded",
      writerStopped: false,
    });

    expect(await probes.probe(world.clinicId)).toEqual({
      readyJobWithoutArtifact: 0,
      inconsistentUploads: 0,
    });
  });

  it("counts a stamped uploaded row behind an expired artifact as inconsistent", async () => {
    const world = seedWorld();
    const termJob = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 1,
      state: "uploaded",
      writerStopped: true,
      artifactState: "expired",
    });

    expect(await probes.probe(world.clinicId)).toEqual({
      readyJobWithoutArtifact: 0,
      inconsistentUploads: 1,
    });
  });

  it("does not count an unstamped unknown row behind a ready artifact as inconsistent", async () => {
    const world = seedWorld();
    const termJob = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 1,
      state: "unknown",
      writerStopped: false,
      artifactState: "ready",
    });

    expect(await probes.probe(world.clinicId)).toEqual({
      readyJobWithoutArtifact: 0,
      inconsistentUploads: 0,
    });
  });

  it("overview does not count a stamped allocated row past its upload deadline as unproven", async () => {
    const world = seedWorld();
    const termJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    seedCleanupUpload(world.clinicId, termJob, {
      attempt: 1,
      state: "allocated",
      writerStopped: true,
      deadlineInSeconds: -10,
    });

    expect(await probes.overview(world.clinicId)).toEqual({
      unproven: 0,
      oldestUnprovenAt: null,
    });
  });
});

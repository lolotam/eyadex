import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfProbeStore } from "../persistence/pg-pdf-probe.ts";
import {
  readFullJob,
  readFullUpload,
  seedCleanupUpload,
  seedReadyBundle,
  seedTerminalJob,
} from "./pdf-cleanup-fixtures.ts";
import { cancelSyntheticActiveJobs, seedWorld, urls } from "./pdf-job-fixtures.ts";
import {
  seedNonTerminalJob,
  seedUploadAndArtifact,
  seedUploadWithExactId,
} from "./pdf-scan-fixtures.ts";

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

describe("PgPdfProbeStore (A9)", () => {
  it("overview returns zero and null when empty, and excludes another clinic", async () => {
    const world = seedWorld();
    const foreignJob = seedTerminalJob(world.otherClinicId, world.otherInvoiceId, "failed");
    seedCleanupUpload(world.otherClinicId, foreignJob, {
      state: "unknown",
      writerStopped: false,
      cleanupDueInSeconds: -10,
    });

    expect(await probes.overview(world.clinicId)).toEqual({
      unproven: 0,
      oldestUnprovenAt: null,
    });
  });

  it("overview counts unproven rows on any job regardless of due time and reports earliest created_at without writing", async () => {
    const world = seedWorld();
    const oldestIso = "2026-01-01T00:00:00.000Z";
    const newerIso = "2026-01-02T00:00:00.000Z";

    const termJob = seedTerminalJob(world.clinicId, world.invoiceId, "failed");
    const uTerm = seedUploadWithExactId(world.clinicId, termJob, randomUUID(), {
      attempt: 1,
      state: "unknown",
      writerStopped: false,
      cleanupDueAt: "2027-01-01T00:00:00.000Z",
      deadlineInSeconds: 600,
      createdAt: oldestIso,
    });
    const runJob = seedNonTerminalJob(world.clinicId, world.invoiceId, "running", {
      attempt: 2,
      fence: 2,
    });
    seedUploadWithExactId(world.clinicId, runJob, randomUUID(), {
      attempt: 1,
      fence: 1,
      state: "allocated",
      writerStopped: false,
      cleanupDueAt: "2027-01-01T00:00:00.000Z",
      deadlineInSeconds: -10,
      createdAt: newerIso,
    });
    // Excluded neighbours: live unknown, live expired allocated, stamped unknown, future-deadline allocated, uploaded
    seedCleanupUpload(world.clinicId, runJob, {
      attempt: 2,
      fence: 2,
      state: "unknown",
      writerStopped: false,
    });
    const runJobLiveAlloc = seedNonTerminalJob(world.clinicId, world.invoiceId, "running", {
      attempt: 2,
      fence: 2,
    });
    seedCleanupUpload(world.clinicId, runJobLiveAlloc, {
      attempt: 2,
      fence: 2,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -10,
    });
    seedCleanupUpload(world.clinicId, runJob, {
      attempt: 3,
      fence: 3,
      state: "unknown",
      writerStopped: true,
    });
    seedCleanupUpload(world.clinicId, runJob, {
      attempt: 4,
      fence: 4,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: 600,
    });
    seedCleanupUpload(world.clinicId, runJob, {
      attempt: 5,
      fence: 5,
      state: "uploaded",
      writerStopped: true,
    });

    const before = readFullUpload(world.clinicId, uTerm);
    const overview = await probes.overview(world.clinicId);
    expect(overview.unproven).toBe(2);
    expect(overview.oldestUnprovenAt?.toISOString()).toBe(oldestIso);
    expect(readFullUpload(world.clinicId, uTerm)).toEqual(before);
  });

  it("probe counts readyJobWithoutArtifact and every inconsistent upload shape without counting neighbours or other clinics", async () => {
    const world = seedWorld();
    const foreignReady = seedNonTerminalJob(world.otherClinicId, world.otherInvoiceId, "ready");
    seedUploadAndArtifact(world.otherClinicId, foreignReady, {
      attempt: 1,
      state: "allocated",
      writerStopped: true,
    });

    // 1 ready job without ready artifact vs 1 healthy ready bundle
    const bareReady = seedNonTerminalJob(world.clinicId, world.invoiceId, "ready");
    seedReadyBundle(world, { jobStatus: "ready" });
    seedTerminalJob(world.clinicId, world.invoiceId, "failed");

    const termJob = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    // invoice_pdf_one_ready allows one ready artifact per job; seedCleanupArtifact inserts as ready
    // before transitioning, so each ready-artifact shape gets its own terminal job.
    const termJobReady1 = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    const termJobReady2 = seedTerminalJob(world.clinicId, world.invoiceId, "superseded");
    // 8 inconsistent shapes
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 1,
      state: "allocated",
      writerStopped: true,
    });
    seedUploadAndArtifact(world.clinicId, termJobReady1, {
      attempt: 2,
      state: "unknown",
      writerStopped: true,
      artifactState: "ready",
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 3,
      state: "uploaded",
      writerStopped: false,
    });
    seedUploadAndArtifact(world.clinicId, termJobReady2, {
      attempt: 4,
      state: "uploaded",
      writerStopped: true,
      artifactState: "ready",
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 5,
      state: "published",
      writerStopped: false,
      artifactState: "expired",
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 6,
      state: "published",
      writerStopped: true,
      artifactState: null,
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 7,
      state: "published",
      writerStopped: true,
      artifactState: "deleting",
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 8,
      state: "published",
      writerStopped: true,
      artifactState: "deleted",
    });

    // Non-inconsistent neighbours on the same clinic
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 9,
      state: "allocated",
      writerStopped: false,
      deadlineInSeconds: -10,
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 10,
      state: "unknown",
      writerStopped: true,
      artifactState: "expired",
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 11,
      state: "uploaded",
      writerStopped: true,
      artifactState: null,
    });
    seedUploadAndArtifact(world.clinicId, termJob, {
      attempt: 12,
      state: "published",
      writerStopped: true,
      artifactState: "expired",
    });

    const beforeJob = readFullJob(world.clinicId, bareReady);
    expect(await probes.probe(world.clinicId)).toEqual({
      readyJobWithoutArtifact: 1,
      inconsistentUploads: 8,
    });
    expect(readFullJob(world.clinicId, bareReady)).toEqual(beforeJob);
  });
});

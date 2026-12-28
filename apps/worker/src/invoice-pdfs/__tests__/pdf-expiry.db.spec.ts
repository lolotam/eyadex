import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { seedReadyBundles } from "./pdf-bundle-batch-fixtures.ts";
import {
  readFullArtifact,
  readFullJob,
  readFullUpload,
  seedCleanupUpload,
  seedReadyBundle,
} from "./pdf-cleanup-fixtures.ts";
import {
  cancelSyntheticActiveJobs,
  owner,
  q,
  secondsFromDbNow,
  seedWorld,
  urls,
} from "./pdf-job-fixtures.ts";
import { startInteractiveOwner, waitUntilAppBlockedOnLock } from "./pdf-lock-fixtures.ts";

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

describe("PgPdfExpiryStore (A9)", () => {
  it("expires a ready artifact past its expiry together with its job and leaves the upload published", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world, { expiresInSeconds: -5 });

    const due = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(due).toEqual([
      { jobId: bundle.jobId, uploadId: bundle.uploadId, artifactId: bundle.artifactId },
    ]);

    const decision = await expiry.expire(world.clinicId, due[0]!);
    expect(decision).toEqual({ kind: "expire" });

    const job = readFullJob(world.clinicId, bundle.jobId);
    const artifact = readFullArtifact(world.clinicId, bundle.artifactId);
    const upload = readFullUpload(world.clinicId, bundle.uploadId);

    expect(job.status).toBe("expired");
    expect(job.ready_until).toBeNull();
    expect(job.cleanup_due_at).not.toBeNull();
    expect(Math.abs(secondsFromDbNow(job.cleanup_due_at!))).toBeLessThan(10);
    expect(artifact.state).toBe("expired");
    expect(upload.state).toBe("published");

    // Second expiry of the same artifact answers gone and writes nothing.
    const second = await expiry.expire(world.clinicId, due[0]!);
    expect(second).toEqual({ kind: "gone" });
  });

  it("expires an artifact seeded at its expiry time, which the clock has passed when expire runs", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world, { expiresInSeconds: 0 });
    const due = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(due).toEqual([
      { jobId: bundle.jobId, uploadId: bundle.uploadId, artifactId: bundle.artifactId },
    ]);
    const decision = await expiry.expire(world.clinicId, due[0]!);
    expect(decision).toEqual({ kind: "expire" });
    expect(readFullArtifact(world.clinicId, bundle.artifactId).state).toBe("expired");
    expect(readFullJob(world.clinicId, bundle.jobId).status).toBe("expired");
  });

  it("frees the current-generation unique key after expiry", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world, { expiresInSeconds: -5 });
    const original = owner(`SELECT invoice_version::text || '|' || render_revision
      FROM invoice_pdf_jobs WHERE clinic_id=${q(world.clinicId)} AND id=${q(bundle.jobId)}`);
    const [invVersion, renderRevision] = original.split("|");

    expect(
      await expiry.expire(world.clinicId, {
        jobId: bundle.jobId,
        uploadId: bundle.uploadId,
        artifactId: bundle.artifactId,
      }),
    ).toEqual({ kind: "expire" });

    const replacementId = randomUUID();
    owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,
        status,attempt,retry_count,fence,clinic_slot,created_at,updated_at)
      VALUES (${q(world.clinicId)},${q(replacementId)},${q(world.invoiceId)},${invVersion},
        ${q(renderRevision!)},'queued',0,0,0,1,clock_timestamp(),clock_timestamp())`);
    expect(readFullJob(world.clinicId, replacementId).status).toBe("queued");
  });

  it("excludes future artifacts, orders oldest first and never starves due rows behind 25 live ones", async () => {
    const world = seedWorld();
    const seeded = seedReadyBundles(world, [
      ...Array.from({ length: 25 }, (_, i) => ({ expiresInSeconds: 3600 + i * 10 })),
      { expiresInSeconds: -120 },
      { expiresInSeconds: -30 },
    ]);
    const due = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(due.map((c) => c.artifactId)).toEqual([seeded[25]!.artifactId, seeded[26]!.artifactId]);
  });

  it("expires 25 due artifacts in two pages of 20 and 5", async () => {
    const world = seedWorld();
    const specs = Array.from({ length: 25 }, (_, i) => ({ expiresInSeconds: -300 + i }));
    seedReadyBundles(world, specs);

    const firstPage = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(firstPage).toHaveLength(20);
    for (const candidate of firstPage) {
      expect(await expiry.expire(world.clinicId, candidate)).toEqual({ kind: "expire" });
    }

    const secondPage = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(secondPage).toHaveLength(5);
    for (const candidate of secondPage) {
      expect(await expiry.expire(world.clinicId, candidate)).toEqual({ kind: "expire" });
    }

    expect(await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE)).toHaveLength(0);
  });

  it("reports anomalies without writing anything", async () => {
    const world = seedWorld();
    const nonReady = seedReadyBundle(world, { expiresInSeconds: -10, jobStatus: "superseded" });
    const mismatch = seedReadyBundle(world, { expiresInSeconds: -10, mirrorOffsetSeconds: 15 });
    const badUpload = seedReadyBundle(world, { expiresInSeconds: -10, uploadState: "uploaded" });

    const cases = [
      { bundle: nonReady, reason: "job_not_ready" },
      { bundle: mismatch, reason: "mirror_mismatch" },
      { bundle: badUpload, reason: "upload_not_published" },
    ] as const;

    for (const { bundle, reason } of cases) {
      const beforeJob = readFullJob(world.clinicId, bundle.jobId);
      const beforeArtifact = readFullArtifact(world.clinicId, bundle.artifactId);
      const decision = await expiry.expire(world.clinicId, {
        jobId: bundle.jobId,
        uploadId: bundle.uploadId,
        artifactId: bundle.artifactId,
      });
      expect(decision).toEqual({ kind: "anomaly", reason });
      expect(readFullJob(world.clinicId, bundle.jobId).updated_at).toBe(beforeJob.updated_at);
      expect(readFullArtifact(world.clinicId, bundle.artifactId).state).toBe(beforeArtifact.state);
    }
  });

  it("isolates tenants: never lists or mutates another clinic's artifact", async () => {
    const world = seedWorld();
    const foreign = seedReadyBundle(world, { otherClinic: true, expiresInSeconds: -60 });

    const page = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(page).toHaveLength(0);

    const decision = await expiry.expire(world.clinicId, {
      jobId: foreign.jobId,
      uploadId: foreign.uploadId,
      artifactId: foreign.artifactId,
    });
    expect(decision).toEqual({ kind: "gone" });
    expect(readFullArtifact(world.otherClinicId, foreign.artifactId).state).toBe("ready");
    expect(readFullJob(world.otherClinicId, foreign.jobId).status).toBe("ready");
  });

  it("omits a due ready artifact whose job is not ready from dueArtifacts and reports job_not_ready on expire", async () => {
    const world = seedWorld();
    const superseded = seedReadyBundle(world, {
      expiresInSeconds: -60,
      jobStatus: "superseded",
    });
    const ready = seedReadyBundle(world, { expiresInSeconds: -30, jobStatus: "ready" });

    const page = await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE);
    expect(page).toEqual([
      { jobId: ready.jobId, uploadId: ready.uploadId, artifactId: ready.artifactId },
    ]);

    const beforeJob = readFullJob(world.clinicId, superseded.jobId);
    const beforeUpload = readFullUpload(world.clinicId, superseded.uploadId);
    const beforeArtifact = readFullArtifact(world.clinicId, superseded.artifactId);

    const decision = await expiry.expire(world.clinicId, {
      jobId: superseded.jobId,
      uploadId: superseded.uploadId,
      artifactId: superseded.artifactId,
    });
    expect(decision).toEqual({ kind: "anomaly", reason: "job_not_ready" });
    expect(readFullJob(world.clinicId, superseded.jobId)).toEqual(beforeJob);
    expect(readFullUpload(world.clinicId, superseded.uploadId)).toEqual(beforeUpload);
    expect(readFullArtifact(world.clinicId, superseded.artifactId)).toEqual(beforeArtifact);
  });

  it("answers gone when the candidate upload id does not match the artifact upload id", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world, { expiresInSeconds: -60 });
    const otherUpload = seedCleanupUpload(world.clinicId, bundle.jobId, {
      attempt: 2,
      state: "unknown",
      writerStopped: true,
    });
    const beforeJob = readFullJob(world.clinicId, bundle.jobId);
    const beforeUpload = readFullUpload(world.clinicId, bundle.uploadId);
    const beforeArtifact = readFullArtifact(world.clinicId, bundle.artifactId);

    expect(
      await expiry.expire(world.clinicId, {
        jobId: bundle.jobId,
        uploadId: otherUpload,
        artifactId: bundle.artifactId,
      }),
    ).toEqual({ kind: "gone" });
    expect(readFullJob(world.clinicId, bundle.jobId)).toEqual(beforeJob);
    expect(readFullUpload(world.clinicId, bundle.uploadId)).toEqual(beforeUpload);
    expect(readFullArtifact(world.clinicId, bundle.artifactId)).toEqual(beforeArtifact);

    expect(
      await expiry.expire(world.clinicId, {
        jobId: bundle.jobId,
        uploadId: bundle.uploadId,
        artifactId: bundle.artifactId,
      }),
    ).toEqual({ kind: "expire" });
  });

  it("answers gone and writes nothing when expire is called on an artifact that is not due", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world, { expiresInSeconds: 3600 });
    const beforeJob = readFullJob(world.clinicId, bundle.jobId);
    const beforeUpload = readFullUpload(world.clinicId, bundle.uploadId);
    const beforeArtifact = readFullArtifact(world.clinicId, bundle.artifactId);

    expect(
      await expiry.expire(world.clinicId, {
        jobId: bundle.jobId,
        uploadId: bundle.uploadId,
        artifactId: bundle.artifactId,
      }),
    ).toEqual({ kind: "gone" });
    expect(readFullJob(world.clinicId, bundle.jobId)).toEqual(beforeJob);
    expect(readFullUpload(world.clinicId, bundle.uploadId)).toEqual(beforeUpload);
    expect(readFullArtifact(world.clinicId, bundle.artifactId)).toEqual(beforeArtifact);
  });

  it("re-reads facts after waiting on the job lock", async () => {
    const world = seedWorld();
    const bundle = seedReadyBundle(world, { expiresInSeconds: -60 });
    const candidate = {
      jobId: bundle.jobId,
      uploadId: bundle.uploadId,
      artifactId: bundle.artifactId,
    };

    expect(await expiry.dueArtifacts(world.clinicId, PDF_SWEEP_PAGE)).toEqual([candidate]);

    const holder = startInteractiveOwner(
      `BEGIN; SELECT id FROM invoice_pdf_jobs WHERE clinic_id=${q(world.clinicId)} AND id=${q(bundle.jobId)} FOR UPDATE;`,
    );
    try {
      await holder.ready;
      const pending = expiry.expire(world.clinicId, candidate);
      const pendingSafe = pending.catch((error: unknown) => error);
      expect(await waitUntilAppBlockedOnLock()).toBe(true);

      holder.send(
        `UPDATE invoice_pdf_artifacts SET state='expired' WHERE clinic_id=${q(world.clinicId)} AND id=${q(bundle.artifactId)};\nCOMMIT;\n\\q\n`,
      );
      await holder.done;

      const decision = await pendingSafe;
      expect(decision).toEqual({ kind: "gone" });
      expect(readFullJob(world.clinicId, bundle.jobId).status).toBe("ready");
    } finally {
      holder.close();
      await holder.done.catch(() => undefined);
    }
  });
});

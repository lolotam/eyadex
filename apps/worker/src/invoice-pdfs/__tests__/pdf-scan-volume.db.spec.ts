import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type Database } from "@eyadex/db";

import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
import { testDbUrls } from "./pdf-runtime-fixtures.ts";
import {
  cleanupVolumeWorld,
  deleteVolumeJobs,
  explainAsApp,
  insertMarkerlessCandidate,
  insertMarkerlessCandidates,
  insertRetiredPublicationCandidate,
  insertRetiredPublicationCandidates,
  seedMarkerlessNoise,
  seedRetiredPublicationNoise,
  seedVolumeWorld,
  type VolumeWorld,
} from "./pdf-volume-fixtures.ts";

const BENCH = process.env["EYADEX_PDF_VOLUME_BENCH"] === "1";
const MARKERLESS_LADDER = BENCH ? [700, 7_000, 70_000] : [700];
const RETIRED_LADDER = BENCH ? [100, 1_000, 10_000] : [100];

const slugPrefix = `p4b3d2b-vol-${randomUUID().slice(0, 8)}`;
let app: Database;
let scans: PgPdfScanStore;
let world: VolumeWorld;

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

async function measure(label: string, run: () => Promise<unknown>): Promise<void> {
  for (let i = 0; i < 3; i += 1) await run();
  const samples: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  console.info(
    JSON.stringify({
      bench: label,
      p50Ms: Number(percentile(sorted, 50).toFixed(2)),
      p95Ms: Number(percentile(sorted, 95).toFixed(2)),
      maxMs: Number((sorted.at(-1) ?? 0).toFixed(2)),
    }),
  );
}

beforeAll(() => {
  app = createDatabase({
    url: testDbUrls().app,
    role: "eyadex_app",
    ids: { newId: randomUUID },
    maxConnections: 4,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
  scans = new PgPdfScanStore(app);
  world = seedVolumeWorld(slugPrefix);
});

afterAll(async () => {
  try {
    const admitted = cleanupVolumeWorld(slugPrefix);
    expect(admitted).toBe(0);
  } finally {
    await app.close();
  }
});

describe("pdf-scan-volume.db", () => {
  it("proves markerlessJobs empty, single late candidate, full 21-item page order, and cross-clinic isolation", async () => {
    const appUrl = testDbUrls().app;
    const explainSql = `SELECT j.id::text FROM invoice_pdf_jobs j WHERE j.clinic_id='${world.clinicId}' AND j.status IN ('failed','cancelled','superseded','expired') AND j.cleanup_due_at IS NULL AND EXISTS (SELECT 1 FROM invoice_pdf_upload_attempts u WHERE u.clinic_id=j.clinic_id AND u.job_id=j.id AND u.state<>'deleted') ORDER BY j.id LIMIT 20`;
    let seededMarkerless = 0;

    for (const size of MARKERLESS_LADDER) {
      const delta = size - seededMarkerless;
      if (delta > 0) {
        seedMarkerlessNoise(world, delta, 1_000 + seededMarkerless);
        seededMarkerless = size;
      }

      expect(await scans.markerlessJobs(world.clinicId, 20)).toEqual([]);
      if (BENCH) {
        await measure(`markerlessJobs:${size}:empty`, () =>
          scans.markerlessJobs(world.clinicId, 20),
        );
        console.info(
          JSON.stringify({
            explain: `markerlessJobs:${size}:empty`,
            ...explainAsApp(appUrl, world.clinicId, explainSql),
          }),
        );
      }

      const foreignJob = insertMarkerlessCandidate(
        world.otherClinicId,
        world.otherInvoiceId,
        900_000 + size,
      );
      const lateJob = insertMarkerlessCandidate(world.clinicId, world.invoiceId, 910_000 + size);
      const singlePage = await scans.markerlessJobs(world.clinicId, 20);
      expect(singlePage).toEqual([lateJob]);
      expect(singlePage).not.toContain(foreignJob);
      if (BENCH) {
        await measure(`markerlessJobs:${size}:single`, () =>
          scans.markerlessJobs(world.clinicId, 20),
        );
        console.info(
          JSON.stringify({
            explain: `markerlessJobs:${size}:single`,
            ...explainAsApp(appUrl, world.clinicId, explainSql),
          }),
        );
      }

      const extraJobs = insertMarkerlessCandidates(
        world.clinicId,
        world.invoiceId,
        920_000 + size,
        20,
      );
      const allJobs = [lateJob, ...extraJobs];
      const expectedOrder = [...allJobs].sort();
      const fullPage = await scans.markerlessJobs(world.clinicId, 20);
      expect(fullPage).toHaveLength(20);
      expect(fullPage).toEqual(expectedOrder.slice(0, 20));
      expect(fullPage).not.toContain(foreignJob);
      if (BENCH) {
        await measure(`markerlessJobs:${size}:full`, () =>
          scans.markerlessJobs(world.clinicId, 20),
        );
        console.info(
          JSON.stringify({
            explain: `markerlessJobs:${size}:full`,
            ...explainAsApp(appUrl, world.clinicId, explainSql),
          }),
        );
      }

      deleteVolumeJobs(world.clinicId, allJobs);
      deleteVolumeJobs(world.otherClinicId, [foreignJob]);
    }
  });

  it("proves retiredPublications empty, single late candidate, full 21-item page order, and cross-clinic isolation", async () => {
    const appUrl = testDbUrls().app;
    const explainSql = `SELECT u.id::text FROM invoice_pdf_upload_attempts u JOIN invoice_pdf_jobs j ON j.clinic_id=u.clinic_id AND j.id=u.job_id WHERE u.clinic_id='${world.clinicId}' AND j.status NOT IN ('failed','cancelled','superseded','expired') AND u.state='published' AND u.writer_stopped_at IS NOT NULL AND EXISTS (SELECT 1 FROM invoice_pdf_artifacts a WHERE a.clinic_id=u.clinic_id AND a.upload_id=u.id AND a.state='expired') ORDER BY u.cleanup_due_at NULLS LAST, u.id LIMIT 20`;
    let seededRetired = 0;

    for (const size of RETIRED_LADDER) {
      const delta = size - seededRetired;
      if (delta > 0) {
        seedRetiredPublicationNoise(world, delta, 200_000 + seededRetired);
        seededRetired = size;
      }

      expect(await scans.retiredPublications(world.clinicId, 20)).toEqual([]);
      if (BENCH) {
        await measure(`retiredPublications:${size}:empty`, () =>
          scans.retiredPublications(world.clinicId, 20),
        );
        console.info(
          JSON.stringify({
            explain: `retiredPublications:${size}:empty`,
            ...explainAsApp(appUrl, world.clinicId, explainSql),
          }),
        );
      }

      const foreign = insertRetiredPublicationCandidate(
        world.otherClinicId,
        world.otherInvoiceId,
        950_000 + size,
        -5_000,
      );
      const late = insertRetiredPublicationCandidate(
        world.clinicId,
        world.invoiceId,
        960_000 + size,
        -3_000,
      );
      const singlePage = await scans.retiredPublications(world.clinicId, 20);
      expect(singlePage).toEqual([late.uploadId]);
      expect(singlePage).not.toContain(foreign.uploadId);
      if (BENCH) {
        await measure(`retiredPublications:${size}:single`, () =>
          scans.retiredPublications(world.clinicId, 20),
        );
        console.info(
          JSON.stringify({
            explain: `retiredPublications:${size}:single`,
            ...explainAsApp(appUrl, world.clinicId, explainSql),
          }),
        );
      }

      const extra = insertRetiredPublicationCandidates(
        world.clinicId,
        world.invoiceId,
        970_000 + size,
        20,
        -2_990,
        10,
      );
      const all = [late, ...extra];
      const fullPage = await scans.retiredPublications(world.clinicId, 20);
      expect(fullPage).toHaveLength(20);
      expect(fullPage).toEqual(all.map((row) => row.uploadId).slice(0, 20));
      expect(fullPage).not.toContain(foreign.uploadId);
      if (BENCH) {
        await measure(`retiredPublications:${size}:full`, () =>
          scans.retiredPublications(world.clinicId, 20),
        );
        console.info(
          JSON.stringify({
            explain: `retiredPublications:${size}:full`,
            ...explainAsApp(appUrl, world.clinicId, explainSql),
          }),
        );
      }

      deleteVolumeJobs(
        world.clinicId,
        all.map((row) => row.jobId),
      );
      deleteVolumeJobs(world.otherClinicId, [foreign.jobId]);
    }
  });
});

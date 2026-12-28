import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDatabase,
  createDispatcherOutbox,
  sql,
  type Database,
  type DispatcherOutbox,
} from "@eyadex/db";

import { PgPdfCleanupStore } from "../persistence/pg-pdf-cleanup.ts";
import { PgPdfClinicFinder } from "../persistence/pg-pdf-clinic-finder.ts";
import { PgPdfExpiryStore } from "../persistence/pg-pdf-expiry.ts";
import { PgPdfProbeStore } from "../persistence/pg-pdf-probe.ts";
import { PgPdfScanStore } from "../persistence/pg-pdf-scan.ts";
import { PDF_EVIDENCE_VISIT_MS } from "../pdf-schedule-policy.ts";
import { createPdfEvidencePurger } from "../purge-pdf-evidence.ts";
import { createPdfEvidenceScan } from "../scan-pdf-evidence.ts";
import { createPdfEvidenceScheduler } from "../schedule-pdf-evidence.ts";
import { createPdfEvidenceSweep } from "../sweep-pdf-evidence.ts";
import { owner } from "./pdf-job-fixtures.ts";
import { testDbUrls } from "./pdf-runtime-fixtures.ts";
import {
  createDeferred,
  createLogCapture,
  createScopedClinicFinder,
} from "./pdf-schedule-fixtures.ts";

const ids = { newId: randomUUID };
const slugPrefix = `p4b3d2b-${randomUUID().slice(0, 8)}`;
let platform: Database;
let app: Database;
let outbox: DispatcherOutbox;

interface SeededEvidence {
  readonly clinicId: string;
  readonly otherClinicId: string;
  readonly suspendedClinicId: string;
  readonly markerlessJobId: string;
  readonly markerlessStorageKey: string;
  readonly expiredJobId: string;
  readonly suspendedAgedJobId: string;
  readonly suspendedDueJobId: string;
}

const DISABLE_PDF_TRIGGERS = `
  ALTER TABLE public.invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
  ALTER TABLE public.invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_clock;
  ALTER TABLE public.invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_guard;
  ALTER TABLE public.invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_clock;`;

const ENABLE_PDF_TRIGGERS = `
  ALTER TABLE public.invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_clock;
  ALTER TABLE public.invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_guard;
  ALTER TABLE public.invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_clock;
  ALTER TABLE public.invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`;

function seedClinicSql(clinicId: string, status: "active" | "suspended", expired: boolean): string {
  const slug = `${slugPrefix}-${clinicId.slice(0, 8)}`;
  const expiresAt = expired
    ? "clock_timestamp() - interval '2 days'"
    : "clock_timestamp() + interval '1 day'";
  return `
    INSERT INTO public.clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
      status,expires_at,max_users,max_branches,created_at,updated_at)
    VALUES ('${clinicId}','${slug}','synthetic','synthetic','general','en','UTC','${status}',
      ${expiresAt},10,10,clock_timestamp(),clock_timestamp());
    INSERT INTO public.branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
    VALUES ('${clinicId}','${clinicId}','synthetic','synthetic',true,clock_timestamp(),clock_timestamp());
    INSERT INTO public.patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,status,created_at,updated_at)
    VALUES ('${clinicId}','${clinicId}','1','synthetic','+96500000000','2000-01-01','male',
      '${clinicId}','active',clock_timestamp(),clock_timestamp());
    INSERT INTO public.clinic_features (clinic_id,id,module,enabled,updated_at)
    VALUES ('${clinicId}','${randomUUID()}','finance',${status === "active"},clock_timestamp());`;
}

function seedFixture(): SeededEvidence {
  const clinicId = randomUUID();
  const otherClinicId = randomUUID();
  const suspendedClinicId = randomUUID();
  const invA = randomUUID();
  const invB = randomUUID();
  const invS = randomUUID();
  const markerlessJobId = randomUUID();
  const markerlessUploadId = randomUUID();
  const expiredJobId = randomUUID();
  const suspendedAgedJobId = randomUUID();
  const suspendedDueJobId = randomUUID();
  const markerlessStorageKey = `clinic/${clinicId}/invoice-pdfs/${markerlessJobId}/${markerlessUploadId}`;

  owner(`
    ${seedClinicSql(clinicId, "active", false)}
    ${seedClinicSql(otherClinicId, "active", false)}
    ${seedClinicSql(suspendedClinicId, "suspended", true)}
    INSERT INTO public.invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
      issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,
      created_by,created_at,updated_at)
    VALUES
      ('${clinicId}','${invA}','${clinicId}','${clinicId}',2026,1,'SYN-1','issued','manual',clock_timestamp(),'KWD',3,0,0,0,0,0,'${clinicId}',clock_timestamp(),clock_timestamp()),
      ('${otherClinicId}','${invB}','${otherClinicId}','${otherClinicId}',2026,1,'SYN-1','issued','manual',clock_timestamp(),'KWD',3,0,0,0,0,0,'${otherClinicId}',clock_timestamp(),clock_timestamp()),
      ('${suspendedClinicId}','${invS}','${suspendedClinicId}','${suspendedClinicId}',2026,1,'SYN-1','issued','manual',clock_timestamp(),'KWD',3,0,0,0,0,0,'${suspendedClinicId}',clock_timestamp(),clock_timestamp());
    ${DISABLE_PDF_TRIGGERS}
    INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,cleanup_due_at,error_code,created_at,updated_at)
    VALUES
      ('${clinicId}','${markerlessJobId}','${invA}',1,'typst-v1:1:1:1','failed',1,0,1,NULL,NULL,'store_unavailable',clock_timestamp()-interval '9 days',clock_timestamp()-interval '9 days'),
      ('${clinicId}','${expiredJobId}','${invA}',2,'typst-v1:1:1:1','cancelled',1,0,1,NULL,clock_timestamp()-interval '9 days','cancelled',clock_timestamp()-interval '9 days',clock_timestamp()-interval '9 days'),
      ('${suspendedClinicId}','${suspendedAgedJobId}','${invS}',1,'typst-v1:1:1:1','cancelled',1,0,1,NULL,NULL,'cancelled',clock_timestamp()-interval '9 days',clock_timestamp()-interval '9 days'),
      ('${suspendedClinicId}','${suspendedDueJobId}','${invS}',2,'typst-v1:1:1:1','cancelled',1,0,1,NULL,clock_timestamp()-interval '1 hour','cancelled',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour');
    INSERT INTO public.invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,storage_key,state,
      upload_deadline_at,writer_stopped_at,cleanup_due_at,created_at,updated_at)
    VALUES ('${clinicId}','${markerlessUploadId}','${markerlessJobId}',1,1,'${markerlessStorageKey}','unknown',
      clock_timestamp()-interval '8 days',clock_timestamp()-interval '8 days',clock_timestamp()-interval '8 days',
      clock_timestamp()-interval '8 days',clock_timestamp()-interval '8 days');
    ${ENABLE_PDF_TRIGGERS}
  `);

  return {
    clinicId,
    otherClinicId,
    suspendedClinicId,
    markerlessJobId,
    markerlessStorageKey,
    expiredJobId,
    suspendedAgedJobId,
    suspendedDueJobId,
  };
}

function cleanupFixture(): void {
  const clinicSelect = `SELECT id FROM public.clinics WHERE slug LIKE '${slugPrefix}-%'`;
  owner(`
    DELETE FROM public.invoice_pdf_artifacts WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.invoice_pdf_upload_attempts WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.invoice_pdf_jobs WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.invoices WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.patients WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.branches WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.clinic_features WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.clinics WHERE slug LIKE '${slugPrefix}-%';
  `);
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_timeout`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

beforeAll(() => {
  const urls = testDbUrls();
  const base = { transactionTimeoutMs: 4_000, connectTimeoutSeconds: 2 };
  platform = createDatabase({
    url: urls.platform,
    role: "eyadex_platform",
    ids,
    maxConnections: 2,
    ...base,
  });
  app = createDatabase({ url: urls.app, role: "eyadex_app", ids, maxConnections: 4, ...base });
  outbox = createDispatcherOutbox({ url: urls.dispatcher, maxConnections: 2, ...base });
});

afterAll(async () => {
  try {
    cleanupFixture();
  } finally {
    await Promise.all([app.close(), platform.close(), outbox.close()]);
  }
});

describe("pdf-evidence-scheduling.db", () => {
  it("runs real sweepPage, scanPage (markerlessJobs repair), probes, purge, and isolates tenants across active and suspended clinics", async () => {
    const fixture = seedFixture();
    const finder = createScopedClinicFinder(
      new PgPdfClinicFinder(platform),
      new Set([fixture.clinicId, fixture.otherClinicId, fixture.suspendedClinicId]),
    );
    const cleanup = new PgPdfCleanupStore(app);
    const expiry = new PgPdfExpiryStore(app);
    const scans = new PgPdfScanStore(app);
    const probes = new PgPdfProbeStore(app);
    const blobs = {
      put: vi.fn(async () => undefined),
      delete: vi.fn(async (_key: string) => undefined),
      exists: vi.fn(async () => false),
    };
    const sweep = createPdfEvidenceSweep({ expiry, cleanup, blobs });
    const scan = createPdfEvidenceScan({ scans, cleanup, blobs });

    const leaked = await app.withTenant(fixture.otherClinicId, async (tx) => {
      const rows = await tx.execute<{ c: number }>(
        sql`SELECT count(*)::int AS c FROM public.invoice_pdf_jobs WHERE clinic_id = ${fixture.clinicId}::uuid`,
      );
      return rows[0]?.c ?? 0;
    });
    expect(leaked).toBe(0);

    const hasMsg = (c: typeof capture, msg: string) => c.lines().some((l) => l["msg"] === msg);
    const capture = createLogCapture();
    const probeDone = createDeferred<void>();
    let probeSettled = false;
    const scheduler = createPdfEvidenceScheduler({
      finder,
      sweep,
      scan,
      probes,
      logger: capture.logger,
      monotonicNow: () => performance.now(),
      wallNow: () => Date.now(),
      timers: {
        after(delayMs: number, run: () => void) {
          if (probeSettled) return () => undefined;
          if (delayMs !== PDF_EVIDENCE_VISIT_MS && hasMsg(capture, "invoice pdf probe completed")) {
            probeSettled = true;
            probeDone.resolve();
            return () => undefined;
          }
          const handle = setTimeout(run, delayMs === PDF_EVIDENCE_VISIT_MS ? delayMs : 0);
          return () => clearTimeout(handle);
        },
      },
    });
    scheduler.start();
    try {
      await withTimeout(probeDone.promise, "probe_done");
    } finally {
      await scheduler.stop();
    }

    const markerlessDeletes = blobs.delete.mock.calls.filter(
      ([key]) => key === fixture.markerlessStorageKey,
    );
    expect(markerlessDeletes).toHaveLength(1);
    const markerlessAfter = await scans.markerlessJobs(fixture.clinicId, 20);
    expect(markerlessAfter).not.toContain(fixture.markerlessJobId);
    expect(
      owner(
        `SELECT cleanup_due_at IS NULL FROM public.invoice_pdf_jobs WHERE clinic_id='${fixture.clinicId}' AND id='${fixture.markerlessJobId}';`,
      ).trim(),
    ).toBe("t");
    expect(
      owner(
        `SELECT cleanup_due_at IS NULL FROM public.invoice_pdf_jobs WHERE clinic_id='${fixture.suspendedClinicId}' AND id='${fixture.suspendedDueJobId}';`,
      ).trim(),
    ).toBe("t");

    const purgeCapture = createLogCapture();
    const purgeDone = createDeferred<void>();
    let purgeSettled = false;
    const purger = createPdfEvidencePurger({
      finder,
      outbox,
      logger: purgeCapture.logger,
      monotonicNow: () => performance.now(),
      timers: {
        after(_delayMs: number, run: () => void) {
          if (purgeSettled) return () => undefined;
          if (purgeCapture.lines().some((l) => l["msg"] === "invoice pdf purge completed")) {
            purgeSettled = true;
            purgeDone.resolve();
            return () => undefined;
          }
          const handle = setTimeout(run, 0);
          return () => clearTimeout(handle);
        },
      },
    });
    purger.start();
    try {
      await withTimeout(purgeDone.promise, "purge_done");
    } finally {
      await purger.stop();
    }

    const remainingAged = owner(
      `SELECT count(*)::int FROM public.invoice_pdf_jobs WHERE clinic_id='${fixture.suspendedClinicId}' AND id='${fixture.suspendedAgedJobId}';`,
    );
    expect(Number(remainingAged)).toBe(0);
    expect(Number(owner(`SELECT admitted FROM public.invoice_pdf_capacity;`))).toBe(0);
  });
});

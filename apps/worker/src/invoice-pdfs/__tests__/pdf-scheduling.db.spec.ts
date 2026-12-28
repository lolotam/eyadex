import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, sql, type Database } from "@eyadex/db";

import { PgPdfClinicEligibility } from "../persistence/pg-pdf-clinic-eligibility.ts";
import { PgPdfClinicFinder } from "../persistence/pg-pdf-clinic-finder.ts";
import { PgPdfJobStore } from "../persistence/pg-pdf-job-store.ts";
import { createPdfJobPoller } from "../poll-pdf-jobs.ts";
import { PDF_CLINIC_PAGE_MAX } from "../ports/pdf-clinic-finder.ts";
import type { LeasedPdfJob } from "../ports/pdf-job-store.ts";
import { owner, readJob } from "./pdf-job-fixtures.ts";
import { testDbUrls } from "./pdf-runtime-fixtures.ts";
import {
  createDeferred,
  createFakeRenderer,
  createLogCapture,
  createScopedClinicFinder,
  makeJobResult,
} from "./pdf-schedule-fixtures.ts";

let platform: Database;
let app: Database;
const ids = { newId: randomUUID };
const slugPrefix = `p4b3d2a-${randomUUID().slice(0, 8)}`;
const RENDERER_REV = "typst-v1";

interface SeededClinic {
  readonly clinicId: string;
  readonly invoiceId: string;
  readonly jobId?: string | undefined;
  readonly secondJobId?: string | undefined;
}

interface ClinicSpec {
  readonly status?: "active" | "suspended";
  readonly expired?: boolean;
  readonly financeEnabled?: boolean;
  readonly queuedJobs?: 0 | 1 | 2;
}

function seedClinics(specs: readonly ClinicSpec[]): SeededClinic[] {
  const statements: string[] = [];
  const seeded: SeededClinic[] = [];
  for (const spec of specs) {
    const clinicId = randomUUID();
    const invoiceId = randomUUID();
    const slug = `${slugPrefix}-${clinicId.slice(0, 8)}`;
    const status = spec.status ?? "active";
    const expires = spec.expired
      ? "clock_timestamp() - interval '1 day'"
      : "clock_timestamp() + interval '1 day'";
    statements.push(
      `INSERT INTO public.clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
         status,expires_at,max_users,max_branches,created_at,updated_at)
       VALUES ('${clinicId}','${slug}','synthetic','synthetic','general','en','UTC','${status}',
         ${expires},10,10,clock_timestamp(),clock_timestamp());`,
      `INSERT INTO public.branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
       VALUES ('${clinicId}','${clinicId}','synthetic','synthetic',true,clock_timestamp(),clock_timestamp());`,
      `INSERT INTO public.patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
         registration_branch_id,status,created_at,updated_at)
       VALUES ('${clinicId}','${clinicId}','1','synthetic','+96500000000','2000-01-01','male',
         '${clinicId}','active',clock_timestamp(),clock_timestamp());`,
      `INSERT INTO public.invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
         issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,
         created_by,created_at,updated_at)
       VALUES ('${clinicId}','${invoiceId}','${clinicId}','${clinicId}',2026,1,'SYN-1','issued','manual',
         clock_timestamp(),'KWD',3,0,0,0,0,0,'${clinicId}',clock_timestamp(),clock_timestamp());`,
      `INSERT INTO public.clinic_features (clinic_id,id,module,enabled,updated_at)
       VALUES ('${clinicId}','${randomUUID()}','finance',${spec.financeEnabled !== false},clock_timestamp());`,
    );
    const count = spec.queuedJobs ?? 0;
    let jobId: string | undefined;
    let secondJobId: string | undefined;
    for (let version = 1; version <= count; version += 1) {
      const id = randomUUID();
      if (version === 1) jobId = id;
      else secondJobId = id;
      statements.push(
        `INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
           attempt,retry_count,fence,clinic_slot,created_at,updated_at)
         VALUES ('${clinicId}','${id}','${invoiceId}',${version},'${RENDERER_REV}:1:1:1','queued',0,0,0,${version},
           clock_timestamp(),clock_timestamp());`,
      );
    }
    seeded.push({ clinicId, invoiceId, jobId, secondJobId });
  }
  owner(statements.join("\n"));
  return seeded;
}

function cleanupSeeded(): void {
  const clinicSelect = `SELECT id FROM public.clinics WHERE slug LIKE '${slugPrefix}-%'`;
  owner(
    `UPDATE public.invoice_pdf_jobs SET status='cancelled',lease_token=NULL,lease_until=NULL,
       deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,cleanup_due_at=clock_timestamp(),
       error_code='cancelled'
     WHERE clinic_id IN (${clinicSelect}) AND status IN ('queued','running','retry_wait');
     ALTER TABLE public.invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
     DELETE FROM public.invoice_pdf_jobs WHERE clinic_id IN (${clinicSelect});
     ALTER TABLE public.invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;
     DELETE FROM public.invoices WHERE clinic_id IN (${clinicSelect});
     DELETE FROM public.patients WHERE clinic_id IN (${clinicSelect});
     DELETE FROM public.branches WHERE clinic_id IN (${clinicSelect});
     DELETE FROM public.clinic_features WHERE clinic_id IN (${clinicSelect});
     DELETE FROM public.clinics WHERE slug LIKE '${slugPrefix}-%';`,
  );
}

beforeAll(() => {
  platform = createDatabase({
    url: testDbUrls().platform,
    role: "eyadex_platform",
    ids,
    maxConnections: 2,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
  app = createDatabase({
    url: testDbUrls().app,
    role: "eyadex_app",
    ids,
    maxConnections: 4,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
});

afterAll(async () => {
  cleanupSeeded();
  await app.close();
  await platform.close();
});

describe("pdf-scheduling.db", () => {
  it("A2 polls fairly across >25 clinics, isolates tenants, and handles empty, busy, failing, and ineligible clinics", async () => {
    const specs: ClinicSpec[] = Array.from({ length: 22 }, () => ({ queuedJobs: 0 }));
    specs.push(
      { queuedJobs: 2 },
      { queuedJobs: 0 },
      { status: "suspended", queuedJobs: 1 },
      { expired: true, queuedJobs: 1 },
      { financeEnabled: false, queuedJobs: 1 },
      { queuedJobs: 1 },
    );
    const seeded = seedClinics(specs);
    const [busy, failing, suspended, expired, financeOff, healthy] = seeded.slice(22) as [
      SeededClinic,
      SeededClinic,
      SeededClinic,
      SeededClinic,
      SeededClinic,
      SeededClinic,
    ];

    const finder = createScopedClinicFinder(
      new PgPdfClinicFinder(platform),
      new Set(seeded.map((c) => c.clinicId)),
    );
    const baseStore = new PgPdfJobStore(app, ids, RENDERER_REV);
    const eligibility = new PgPdfClinicEligibility(app);
    const capture = createLogCapture();
    const renderer = createFakeRenderer();
    const seenClinics = new Set<string>();
    const allDone = createDeferred<void>();
    let failedOnce = false;

    const markDone = () => {
      if (failedOnce && seenClinics.size >= 5) allDone.resolve();
    };

    const store = {
      claimNext: async (clinicId: string) => {
        if (clinicId === failing.clinicId && !failedOnce) {
          failedOnce = true;
          throw new Error("claim_injected_failure");
        }
        return baseStore.claimNext(clinicId);
      },
    };

    // Platform receives IDs only across all 28 clinics (> 25 page size)
    const firstPage = await finder.page(null, PDF_CLINIC_PAGE_MAX);
    expect(firstPage).toHaveLength(25);
    const secondPage = await finder.page(firstPage[24]!, PDF_CLINIC_PAGE_MAX);
    expect(secondPage.length).toBeGreaterThanOrEqual(3);

    // Tenant isolation check as eyadex_app
    const foreignCount = await app.withTenant(healthy.clinicId, async (tx) => {
      const rows = await tx.execute<{ count: string }>(
        sql`SELECT count(*)::text AS count FROM public.invoice_pdf_jobs WHERE clinic_id = ${suspended.clinicId}::uuid`,
      );
      return Number(rows[0]?.count ?? "0");
    });
    expect(foreignCount).toBe(0);

    const timers = {
      after(_delayMs: number, run: () => void) {
        markDone();
        const handle = setTimeout(run, 0);
        return () => clearTimeout(handle);
      },
    };

    const poller = createPdfJobPoller({
      finder,
      renderer,
      store,
      execute: async (job: LeasedPdfJob) => {
        seenClinics.add(job.clinicId);
        if ((await eligibility.eligible(job.clinicId)) === "ineligible") {
          await baseStore.recordFailure(job, "cancelled");
          return makeJobResult({ outcome: "cancelled" });
        }
        await baseStore.supersede(job);
        return makeJobResult({ outcome: "superseded" });
      },
      logger: capture.logger,
      monotonicNow: () => performance.now(),
      onRetired: () => {},
      timers,
    });

    const timeout = setTimeout(
      () => allDone.reject(new Error("timed out waiting for scheduled clinics")),
      15_000,
    );
    poller.start();
    try {
      await allDone.promise;
    } finally {
      clearTimeout(timeout);
      await poller.stop();
    }

    expect(failedOnce).toBe(true);
    expect(seenClinics.has(busy.clinicId)).toBe(true);
    expect(seenClinics.has(suspended.clinicId)).toBe(true);
    expect(seenClinics.has(expired.clinicId)).toBe(true);
    expect(seenClinics.has(financeOff.clinicId)).toBe(true);
    expect(seenClinics.has(healthy.clinicId)).toBe(true);

    expect(readJob(suspended.clinicId, suspended.jobId!).status).toBe("cancelled");
    expect(readJob(expired.clinicId, expired.jobId!).status).toBe("cancelled");
    expect(readJob(financeOff.clinicId, financeOff.jobId!).status).toBe("cancelled");
    expect(readJob(busy.clinicId, busy.jobId!).status).toBe("superseded");
    expect(readJob(healthy.clinicId, healthy.jobId!).status).toBe("superseded");
    expect(capture.lines().some((l) => l["msg"] === "invoice pdf poll failed")).toBe(true);
  });
});

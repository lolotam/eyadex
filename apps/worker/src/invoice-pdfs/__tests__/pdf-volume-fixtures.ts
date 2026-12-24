import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { owner } from "./pdf-job-fixtures.ts";

export interface VolumeWorld {
  readonly slugPrefix: string;
  readonly clinicId: string;
  readonly otherClinicId: string;
  readonly invoiceId: string;
  readonly otherInvoiceId: string;
}

export interface ExplainSummary {
  readonly nodeTypes: string[];
  readonly executionTimeMs: number;
  readonly sharedHitBlocks: number;
  readonly sharedReadBlocks: number;
}

export interface RetiredPublicationIds {
  readonly jobId: string;
  readonly uploadId: string;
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

export function seedVolumeWorld(slugPrefix: string): VolumeWorld {
  const clinicId = randomUUID();
  const otherClinicId = randomUUID();
  const invoiceId = randomUUID();
  const otherInvoiceId = randomUUID();

  const clinicSql = (id: string, invId: string) => `
    INSERT INTO public.clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
      status,expires_at,max_users,max_branches,created_at,updated_at)
    VALUES ('${id}','${slugPrefix}-${id.slice(0, 8)}','synthetic','synthetic','general','en','UTC','active',
      clock_timestamp()+interval '1 day',10,10,clock_timestamp(),clock_timestamp());
    INSERT INTO public.branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
    VALUES ('${id}','${id}','synthetic','synthetic',true,clock_timestamp(),clock_timestamp());
    INSERT INTO public.patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,status,created_at,updated_at)
    VALUES ('${id}','${id}','1','synthetic','+96500000000','2000-01-01','male',
      '${id}','active',clock_timestamp(),clock_timestamp());
    INSERT INTO public.invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
      issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,
      created_by,created_at,updated_at)
    VALUES ('${id}','${invId}','${id}','${id}',2026,1,'SYN-1','issued','manual',
      clock_timestamp(),'KWD',3,0,0,0,0,0,'${id}',clock_timestamp(),clock_timestamp());`;

  owner(`${clinicSql(clinicId, invoiceId)}\n${clinicSql(otherClinicId, otherInvoiceId)}`);
  return { slugPrefix, clinicId, otherClinicId, invoiceId, otherInvoiceId };
}

/** Seeds bulk terminal jobs (half upload-free, half with deleted-only attempts) with cleanup_due_at IS NULL. */
export function seedMarkerlessNoise(world: VolumeWorld, count: number, versionStart: number): void {
  if (count <= 0) return;
  const half = Math.floor(count / 2);
  owner(`
    ${DISABLE_PDF_TRIGGERS}
    WITH gen AS (
      SELECT g, gen_random_uuid() AS jid, gen_random_uuid() AS uid
      FROM generate_series(1, ${count}) AS g
    ), ins_jobs AS (
      INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
        attempt,retry_count,fence,clinic_slot,cleanup_due_at,error_code,created_at,updated_at)
      SELECT '${world.clinicId}', jid, '${world.invoiceId}', ${versionStart} + g, 'typst-v1:1:1:1', 'cancelled',
        1, 0, 1, NULL, NULL, 'cancelled',
        clock_timestamp() - (g % 7) * interval '1 day',
        clock_timestamp() - (g % 7) * interval '1 day'
      FROM gen
      RETURNING id
    )
    INSERT INTO public.invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,storage_key,state,
      upload_deadline_at,writer_stopped_at,cleanup_due_at,terminal_at,deleted_at,created_at,updated_at)
    SELECT '${world.clinicId}', uid, jid, 1, 1,
      'clinic/${world.clinicId}/invoice-pdfs/' || jid::text || '/' || uid::text,
      'deleted',
      clock_timestamp() - interval '2 days',
      clock_timestamp() - interval '2 days',
      NULL,
      clock_timestamp() - interval '2 days',
      clock_timestamp() - interval '1 day',
      clock_timestamp() - (g % 7) * interval '1 day',
      clock_timestamp() - (g % 7) * interval '1 day'
    FROM gen WHERE g <= ${half};
    ${ENABLE_PDF_TRIGGERS}
    ANALYZE public.invoice_pdf_jobs;
    ANALYZE public.invoice_pdf_upload_attempts;
  `);
}

/** Seeds bulk non-terminal published attempts behind ready artifacts (noise for retiredPublications). */
export function seedRetiredPublicationNoise(
  world: VolumeWorld,
  count: number,
  versionStart: number,
): void {
  if (count <= 0) return;
  owner(`
    ${DISABLE_PDF_TRIGGERS}
    CREATE TEMP TABLE _vol_retired ON COMMIT DROP AS
      SELECT g, gen_random_uuid() AS jid, gen_random_uuid() AS uid, gen_random_uuid() AS aid
      FROM generate_series(1, ${count}) AS g;
    INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,ready_until,created_at,updated_at)
    SELECT '${world.clinicId}', jid, '${world.invoiceId}', ${versionStart} + g, 'typst-v1:1:1:1', 'ready',
      1, 0, 1, NULL, clock_timestamp() + interval '1 day',
      clock_timestamp() - (g % 7) * interval '1 day',
      clock_timestamp() - (g % 7) * interval '1 day'
    FROM _vol_retired;
    INSERT INTO public.invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,storage_key,state,
      upload_deadline_at,writer_stopped_at,cleanup_due_at,created_at,updated_at)
    SELECT '${world.clinicId}', uid, jid, 1, 1,
      'clinic/${world.clinicId}/invoice-pdfs/' || jid::text || '/' || uid::text,
      'published',
      clock_timestamp() - interval '1 hour',
      clock_timestamp() - interval '1 hour',
      NULL,
      clock_timestamp() - (g % 7) * interval '1 day',
      clock_timestamp() - (g % 7) * interval '1 day'
    FROM _vol_retired;
    INSERT INTO public.invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,cipher_key_version,
      byte_length,published_at,expires_at,deleted_at)
    SELECT '${world.clinicId}', aid, jid, uid, 'ready', 1, 128,
      clock_timestamp() - interval '1 hour',
      clock_timestamp() + interval '1 day',
      NULL
    FROM _vol_retired;
    ${ENABLE_PDF_TRIGGERS}
    ANALYZE public.invoice_pdf_jobs;
    ANALYZE public.invoice_pdf_upload_attempts;
    ANALYZE public.invoice_pdf_artifacts;
  `);
}

export function insertMarkerlessCandidates(
  clinicId: string,
  invoiceId: string,
  versionStart: number,
  count: number,
): string[] {
  if (count <= 0) return [];
  const rows = Array.from({ length: count }, (_, i) => ({
    jobId: randomUUID(),
    uploadId: randomUUID(),
    version: versionStart + i,
  }));
  const jobValues = rows
    .map(
      (r) =>
        `('${clinicId}','${r.jobId}','${invoiceId}',${r.version},'typst-v1:1:1:1','failed',1,0,1,NULL,NULL,'store_unavailable',clock_timestamp(),clock_timestamp())`,
    )
    .join(",");
  const uploadValues = rows
    .map(
      (r) =>
        `('${clinicId}','${r.uploadId}','${r.jobId}',1,1,'clinic/${clinicId}/invoice-pdfs/${r.jobId}/${r.uploadId}','unknown',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour',clock_timestamp(),clock_timestamp())`,
    )
    .join(",");
  owner(`${DISABLE_PDF_TRIGGERS}
    INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,attempt,retry_count,fence,clinic_slot,cleanup_due_at,error_code,created_at,updated_at) VALUES ${jobValues};
    INSERT INTO public.invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,storage_key,state,upload_deadline_at,writer_stopped_at,cleanup_due_at,created_at,updated_at) VALUES ${uploadValues};
    ${ENABLE_PDF_TRIGGERS}`);
  return rows.map((r) => r.jobId);
}

export const insertMarkerlessCandidate = (clinicId: string, invoiceId: string, version: number) =>
  insertMarkerlessCandidates(clinicId, invoiceId, version, 1)[0]!;

export function insertRetiredPublicationCandidates(
  clinicId: string,
  invoiceId: string,
  versionStart: number,
  count: number,
  baseOffsetSeconds: number,
  stepSeconds: number,
): RetiredPublicationIds[] {
  if (count <= 0) return [];
  const rows = Array.from({ length: count }, (_, i) => ({
    jobId: randomUUID(),
    uploadId: randomUUID(),
    artifactId: randomUUID(),
    version: versionStart + i,
    dueOffsetSeconds: baseOffsetSeconds + i * stepSeconds,
  }));
  const jobValues = rows
    .map(
      (r) =>
        `('${clinicId}','${r.jobId}','${invoiceId}',${r.version},'typst-v1:1:1:1','ready',1,0,1,NULL,clock_timestamp()+interval '1 day',clock_timestamp(),clock_timestamp())`,
    )
    .join(",");
  const uploadValues = rows
    .map(
      (r) =>
        `('${clinicId}','${r.uploadId}','${r.jobId}',1,1,'clinic/${clinicId}/invoice-pdfs/${r.jobId}/${r.uploadId}','published',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour',clock_timestamp()+make_interval(secs => ${r.dueOffsetSeconds}),clock_timestamp(),clock_timestamp())`,
    )
    .join(",");
  const artifactValues = rows
    .map(
      (r) =>
        `('${clinicId}','${r.artifactId}','${r.jobId}','${r.uploadId}','ready',1,128,clock_timestamp()-interval '2 hours',clock_timestamp()+interval '1 hour',NULL)`,
    )
    .join(",");
  const artifactIds = rows.map((r) => `'${r.artifactId}'`).join(",");
  owner(`${DISABLE_PDF_TRIGGERS}
    INSERT INTO public.invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,attempt,retry_count,fence,clinic_slot,ready_until,created_at,updated_at) VALUES ${jobValues};
    INSERT INTO public.invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,storage_key,state,upload_deadline_at,writer_stopped_at,cleanup_due_at,created_at,updated_at) VALUES ${uploadValues};
    INSERT INTO public.invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,cipher_key_version,byte_length,published_at,expires_at,deleted_at) VALUES ${artifactValues};
    UPDATE public.invoice_pdf_artifacts SET state='expired', published_at=published_at-interval '25 hours', expires_at=expires_at-interval '25 hours' WHERE clinic_id='${clinicId}' AND id IN (${artifactIds});
    ${ENABLE_PDF_TRIGGERS}`);
  return rows.map(({ jobId, uploadId }) => ({ jobId, uploadId }));
}

export const insertRetiredPublicationCandidate = (
  clinicId: string,
  invoiceId: string,
  version: number,
  dueOffsetSeconds: number,
) => insertRetiredPublicationCandidates(clinicId, invoiceId, version, 1, dueOffsetSeconds, 0)[0]!;

export function deleteVolumeJobs(clinicId: string, jobIds: readonly string[]): void {
  if (jobIds.length === 0) return;
  const list = jobIds.map((id) => `'${id}'`).join(",");
  owner(`
    DELETE FROM public.invoice_pdf_artifacts WHERE clinic_id='${clinicId}' AND job_id IN (${list});
    DELETE FROM public.invoice_pdf_upload_attempts WHERE clinic_id='${clinicId}' AND job_id IN (${list});
    DELETE FROM public.invoice_pdf_jobs WHERE clinic_id='${clinicId}' AND id IN (${list});
  `);
}

export function explainAsApp(appUrl: string, clinicId: string, queryText: string): ExplainSummary {
  const script = `
    BEGIN;
    SELECT set_config('app.clinic_id', '${clinicId}', true);
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText};
    ROLLBACK;
  `;
  const stdout = execFileSync("psql", [appUrl, "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: script,
    env: { ...process.env, PGCLIENTENCODING: "UTF8" },
    encoding: "utf8",
  });
  const jsonStart = stdout.split(/\r?\n/).findIndex((line) => /^\s*\[/.test(line));
  const payload = stdout
    .split(/\r?\n/)
    .slice(jsonStart >= 0 ? jsonStart : 0)
    .join("\n")
    .trim();
  const parsed = JSON.parse(payload) as Array<{
    Plan?: Record<string, unknown>;
    "Execution Time"?: number;
  }>;
  const root = parsed[0];
  const nodes: string[] = [];
  const walk = (node: Record<string, unknown> | undefined) => {
    if (!node) return;
    if (typeof node["Node Type"] === "string") nodes.push(node["Node Type"]);
    if (Array.isArray(node["Plans"])) {
      for (const child of node["Plans"]) walk(child as Record<string, unknown>);
    }
  };
  walk(root?.Plan);
  return {
    nodeTypes: nodes,
    executionTimeMs: Number(root?.["Execution Time"] ?? 0),
    sharedHitBlocks: Number(root?.Plan?.["Shared Hit Blocks"] ?? 0),
    sharedReadBlocks: Number(root?.Plan?.["Shared Read Blocks"] ?? 0),
  };
}

export function cleanupVolumeWorld(slugPrefix: string): number {
  const clinicSelect = `SELECT id FROM public.clinics WHERE slug LIKE '${slugPrefix}-%'`;
  owner(`
    DELETE FROM public.invoice_pdf_artifacts WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.invoice_pdf_upload_attempts WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.invoice_pdf_jobs WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.invoices WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.patients WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.branches WHERE clinic_id IN (${clinicSelect});
    DELETE FROM public.clinics WHERE slug LIKE '${slugPrefix}-%';
  `);
  return Number(owner("SELECT admitted FROM public.invoice_pdf_capacity;"));
}

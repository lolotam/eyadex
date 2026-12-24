import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const need = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
};

export const urls = () => ({
  owner: need("EYADEX_TEST_OWNER_URL"),
  app: need("EYADEX_TEST_APP_URL"),
});
export const q = (value: string) => `'${value.replace(/'/g, "''")}'`;

export function owner(query: string): string {
  // Windows can replace Arabic in argv with question marks. Feed UTF-8 over stdin and
  // keep each fixture batch atomic, including temporary changes to trigger state.
  return execFileSync(
    "psql",
    [urls().owner, "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-1", "-f", "-"],
    {
      input: query,
      env: { ...process.env, PGCLIENTENCODING: "UTF8" },
      encoding: "utf8",
    },
  ).trim();
}

/**
 * يلغي مهام الـPDF النشطة لعيّنات هذه الاختبارات.
 * سعة الـPDF العالمية (100 مهمة) عدّاد واحد على مستوى القاعدة، وصفوف عيّنات الاختبار
 * لا تُلفَّ في معاملة، فبدون هذا التنظيف تتراكم بين الاختبارات حتى يمتلئ العدّاد
 * ويبدأ الاختبار في الفشل بسبب مهمة سليمة من اختبار سابق.
 */
export function cancelSyntheticActiveJobs(): void {
  owner(`UPDATE invoice_pdf_jobs AS j SET status='cancelled',lease_token=NULL,lease_until=NULL,
    deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,cleanup_due_at=clock_timestamp(),
    error_code='cancelled'
    FROM clinics AS c WHERE c.id=j.clinic_id AND c.slug LIKE 'p4a-%'
      AND j.status IN ('queued','running','retry_wait')`);
}

export function ownerJson<T>(query: string): T {
  return JSON.parse(owner(`SELECT coalesce(json_agg(r), '[]') FROM (${query}) r`) || "[]") as T;
}

export interface World {
  readonly clinicId: string;
  readonly otherClinicId: string;
  readonly invoiceId: string;
  readonly otherInvoiceId: string;
}

function seedClinic(): { clinicId: string; invoiceId: string } {
  const clinicId = randomUUID();
  const invoiceId = randomUUID();
  const slug = `p4a-${clinicId.slice(0, 8)}`;
  owner(`INSERT INTO clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
      status,expires_at,max_users,max_branches,created_at,updated_at)
    VALUES (${q(clinicId)},${q(slug)},'synthetic','synthetic','general','en','UTC','active',
      clock_timestamp()+interval '1 day',10,10,clock_timestamp(),clock_timestamp());
    INSERT INTO branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
    VALUES (${q(clinicId)},${q(clinicId)},'synthetic','synthetic',true,clock_timestamp(),clock_timestamp());
    INSERT INTO patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,status,created_at,updated_at)
    VALUES (${q(clinicId)},${q(clinicId)},'1','synthetic','+96500000000','2000-01-01','male',
      ${q(clinicId)},'active',clock_timestamp(),clock_timestamp());
    INSERT INTO invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
      issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,
      created_by,created_at,updated_at)
    VALUES (${q(clinicId)},${q(invoiceId)},${q(clinicId)},${q(clinicId)},2026,1,'SYN-1','issued','manual',
      clock_timestamp(),'KWD',3,0,0,0,0,0,${q(clinicId)},clock_timestamp(),clock_timestamp())`);
  return { clinicId, invoiceId };
}

export function seedWorld(): World {
  const first = seedClinic();
  const second = seedClinic();
  return {
    clinicId: first.clinicId,
    otherClinicId: second.clinicId,
    invoiceId: first.invoiceId,
    otherInvoiceId: second.invoiceId,
  };
}

let version = 0;
let slot = 0;

export function insertJob(
  world: World,
  options: { otherClinic?: boolean; createdSecondsAgo?: number } = {},
): string {
  const jobId = randomUUID();
  const clinicId = options.otherClinic === true ? world.otherClinicId : world.clinicId;
  const invoiceId = options.otherClinic === true ? world.otherInvoiceId : world.invoiceId;
  version += 1;
  slot = (slot % 10) + 1;
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    VALUES (${q(clinicId)},${q(jobId)},${q(invoiceId)},${version},'typst:1:1:1','queued',0,0,0,
      ${slot},clock_timestamp(),clock_timestamp())`);
  // invoice_pdf_job_clock replaces created_at on insert. Age only the requested test row.
  if (options.createdSecondsAgo !== undefined) {
    rewriteGuarded(
      clinicId,
      jobId,
      `created_at=created_at-(${options.createdSecondsAgo}*interval '1 second')`,
    );
  }
  return jobId;
}

function rewriteGuarded(clinicId: string, jobId: string, update: string): void {
  owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    UPDATE invoice_pdf_jobs SET ${update} WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
}

export function expireJob(
  clinicId: string,
  jobId: string,
  attempt: number,
  retryCount: number,
): void {
  rewriteGuarded(
    clinicId,
    jobId,
    `status='running',attempt=${attempt},retry_count=${retryCount},fence=${attempt},
      lease_token=${q(randomUUID())}::uuid,lease_until=clock_timestamp()-interval '1 second',
      deadline_at=clock_timestamp()-interval '1 second',next_attempt_at=NULL,error_code=NULL,
      cleanup_due_at=NULL,updated_at=clock_timestamp()`,
  );
}

export function setLeaseWindow(
  clinicId: string,
  jobId: string,
  leaseSeconds: number,
  deadlineSeconds: number,
): void {
  rewriteGuarded(
    clinicId,
    jobId,
    `lease_until=clock_timestamp()+(${leaseSeconds}*interval '1 second'),
      deadline_at=clock_timestamp()+(${deadlineSeconds}*interval '1 second')`,
  );
}

export function setRetryDelay(clinicId: string, jobId: string, seconds: number): void {
  rewriteGuarded(clinicId, jobId, `next_attempt_at=updated_at+(${seconds}*interval '1 second')`);
}

export function retryWaitJob(
  clinicId: string,
  jobId: string,
  options: { attempt?: number; retryCount?: number; inSeconds?: number } = {},
): void {
  const attempt = options.attempt ?? 1;
  const retries = options.retryCount ?? 1;
  const due = options.inSeconds ?? 3600;
  rewriteGuarded(
    clinicId,
    jobId,
    `status='retry_wait',attempt=${attempt},retry_count=${retries},fence=${attempt},
      lease_token=NULL,lease_until=NULL,deadline_at=NULL,
      next_attempt_at=clock_timestamp()+(${due}*interval '1 second'),error_code='lease_expired',
      cleanup_due_at=NULL,updated_at=clock_timestamp()`,
  );
}

export interface JobRow {
  readonly status: string;
  readonly attempt: number;
  readonly retry_count: number;
  readonly fence: string;
  readonly lease_token: string | null;
  readonly lease_until: string | null;
  readonly deadline_at: string | null;
  readonly next_attempt_at: string | null;
  readonly clinic_slot: number | null;
  readonly cleanup_due_at: string | null;
  readonly error_code: string | null;
}

export function readJob(clinicId: string, jobId: string): JobRow {
  return ownerJson<JobRow[]>(`SELECT status,attempt,retry_count,fence::text,lease_token::text,
    lease_until::text,deadline_at::text,next_attempt_at::text,clinic_slot,cleanup_due_at::text,error_code
    FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)}`)[0]!;
}

export function secondsFromDbNow(iso: string): number {
  return Number(owner(`SELECT extract(epoch FROM (${q(iso)}::timestamptz-clock_timestamp()))`));
}

export interface UploadRow {
  readonly id: string;
  readonly job_id: string;
  readonly attempt: number;
  readonly fence: string;
  readonly state: string;
  readonly storage_key: string;
  readonly upload_deadline_at: string;
  readonly writer_stopped_at: string | null;
  readonly cleanup_due_at: string | null;
  readonly deleted_at: string | null;
  readonly terminal_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/**
 * يزرع صف محاولة رفع كـ `allocated` ثم يوصله للحالة والموعد المطلوبين.
 *
 * الحارس `invoice_pdf_upload_guard` بيرفض أي صف مينفعش يتكتب من `eyadex_app` — حالة غير
 * `allocated` أو سياج مش مطابق للمهمة أو موعد فاتح — فالإدراج بيتم بالحارس متوقف، والتحديث اللي
 * بعده هو اللي بيكتب الحالة النهائية، عشان `deleted_at` و`terminal_at` يتحسبوا من ساعة القاعدة.
 */
export function seedUploadRow(
  clinicId: string,
  jobId: string,
  options: { attempt?: number; fence?: number; state?: string; deadlineInSeconds?: number } = {},
): string {
  const uploadId = randomUUID();
  const attempt = options.attempt ?? 1;
  const fence = options.fence ?? attempt;
  const state = options.state ?? "allocated";
  const deadline = options.deadlineInSeconds ?? 30;
  owner(`ALTER TABLE invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_guard;
    INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,state,storage_key,
      upload_deadline_at,created_at,updated_at)
    VALUES (${q(clinicId)},${q(uploadId)},${q(jobId)},${attempt},${fence},'allocated',
      'clinic/'||${q(clinicId)}::uuid::text||'/invoice-pdfs/'||${q(jobId)}::uuid::text||'/'||${q(uploadId)}::uuid::text,
      clock_timestamp()+interval '30 seconds',clock_timestamp(),clock_timestamp());
    ALTER TABLE invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_guard;
    UPDATE invoice_pdf_upload_attempts SET state=${q(state)},
      upload_deadline_at=clock_timestamp()+(${deadline}*interval '1 second'),
      writer_stopped_at=CASE WHEN ${q(state)} IN ('deleting','deleted') THEN clock_timestamp() END
    WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)};`);
  return uploadId;
}

export function readUploadRows(clinicId: string, jobId: string): UploadRow[] {
  return ownerJson<UploadRow[]>(`SELECT id::text,job_id::text,attempt,fence::text,state,storage_key,
    upload_deadline_at::text,writer_stopped_at::text,cleanup_due_at::text,deleted_at::text,terminal_at::text,
    created_at::text,updated_at::text FROM invoice_pdf_upload_attempts
    WHERE clinic_id=${q(clinicId)} AND job_id=${q(jobId)} ORDER BY attempt,id`);
}

export interface LockHold {
  readonly ready: Promise<void>;
  readonly done: Promise<void>;
  stop(): void;
}

export function holdJobLock(clinicId: string, jobId: string, seconds = 10): LockHold {
  const marker = `p4a-${randomUUID().replace(/-/g, "")}`;
  const dir = mkdtempSync(join(tmpdir(), "eyadex-p4a-claim-"));
  const file = join(dir, "hold.sql");
  writeFileSync(
    file,
    `BEGIN;\nSELECT id FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)} FOR UPDATE;\nSELECT pg_sleep(${seconds});\nCOMMIT;\n`,
    "ascii",
  );
  let exited: number | null = null;
  const child: ChildProcess = spawn("psql", [urls().owner, "-v", "ON_ERROR_STOP=1", "-f", file], {
    stdio: "ignore",
    env: { ...process.env, PGAPPNAME: marker },
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      exited = code ?? 1;
      rmSync(dir, { recursive: true, force: true });
      if (code === 0) resolve();
      else reject(new Error(`psql lock holder exited ${code}`));
    });
  });
  const ready = (async () => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (exited !== null) throw new Error(`lock holder exited early (${exited})`);
      const held = owner(`SELECT count(*) FROM pg_stat_activity
        WHERE pid<>pg_backend_pid() AND application_name='${marker}' AND wait_event='PgSleep'`);
      if (held === "1") return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    child.kill();
    throw new Error("lock holder did not reach PgSleep");
  })();
  return { ready, done, stop: () => child.kill() };
}

import { randomUUID } from "node:crypto";
import { type Database } from "@eyadex/db";

import type { PdfPublishJob, PdfPublishSources } from "../ports/pdf-artifact-ledger.ts";
import type { LeasedPdfJob } from "../ports/pdf-job-store.ts";
import { owner, q, seedWorld, type World } from "./pdf-job-fixtures.ts";

export interface PublishWorld extends World {
  readonly branchId: string;
  readonly patientId: string;
  readonly otherBranchId: string;
  readonly otherPatientId: string;
}

export const TRUSTED_RENDERER = "typst";

let publishSlot = 0;
let syntheticPatientSeq = 1;

export function insertPublishJob(
  world: PublishWorld,
  options: { otherClinic?: boolean; createdSecondsAgo?: number; slot?: number } = {},
): string {
  const jobId = randomUUID();
  const clinicId = options.otherClinic === true ? world.otherClinicId : world.clinicId;
  const invoiceId = options.otherClinic === true ? world.otherInvoiceId : world.invoiceId;
  publishSlot = (publishSlot % 10) + 1;
  const slot = options.slot ?? publishSlot;
  const ageExpr =
    options.createdSecondsAgo === undefined
      ? ""
      : `ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
         UPDATE invoice_pdf_jobs SET created_at=created_at-(${options.createdSecondsAgo}*interval '1 second')
           WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
         ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`;
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    SELECT ${q(clinicId)},${q(jobId)},i.id,i.version,
      ${q(TRUSTED_RENDERER)}||':'||c.pdf_display_revision||':'||b.pdf_display_revision||':'||p.pdf_display_revision,
      'queued',0,0,0,${slot},clock_timestamp(),clock_timestamp()
    FROM invoices i
    JOIN clinics c ON c.id=i.clinic_id
    JOIN branches b ON b.clinic_id=i.clinic_id AND b.id=i.branch_id
    JOIN patients p ON p.clinic_id=i.clinic_id AND p.id=i.patient_id
    WHERE i.clinic_id=${q(clinicId)} AND i.id=${q(invoiceId)};
    ${ageExpr}`);
  return jobId;
}

export function seedPublishWorld(): PublishWorld {
  const base = seedWorld();
  enableFinanceFeature(base.clinicId, true);
  enableFinanceFeature(base.otherClinicId, true);
  return {
    ...base,
    branchId: base.clinicId,
    patientId: base.clinicId,
    otherBranchId: base.otherClinicId,
    otherPatientId: base.otherClinicId,
  };
}

export function publishJobOf(lease: LeasedPdfJob): PdfPublishJob {
  return {
    clinicId: lease.clinicId,
    jobId: lease.jobId,
    invoiceId: lease.invoiceId,
    invoiceVersion: lease.invoiceVersion,
    renderRevision: lease.renderRevision,
    attempt: lease.attempt,
    fence: lease.fence,
    leaseToken: lease.leaseToken,
  };
}

export function sourcesOf(
  world: PublishWorld,
  overrides: Partial<PdfPublishSources> = {},
): PdfPublishSources {
  return {
    patientId: world.patientId,
    branchId: world.branchId,
    rendererRevision: TRUSTED_RENDERER,
    ...overrides,
  };
}

export function enableFinanceFeature(clinicId: string, enabled: boolean): void {
  owner(`INSERT INTO clinic_features (clinic_id,id,module,enabled,updated_at)
    VALUES (${q(clinicId)},${q(randomUUID())},'finance',${enabled ? "true" : "false"},clock_timestamp())
    ON CONFLICT (clinic_id,module) DO UPDATE SET enabled=EXCLUDED.enabled,updated_at=clock_timestamp()`);
}

export function deleteFinanceFeature(clinicId: string): void {
  owner(`DELETE FROM clinic_features WHERE clinic_id=${q(clinicId)} AND module='finance'`);
}

export function setClinicStatus(clinicId: string, status: "trial" | "active" | "suspended"): void {
  owner(`UPDATE clinics SET status=${q(status)} WHERE id=${q(clinicId)}`);
}

export function setClinicExpirySeconds(clinicId: string, secondsFromNow: number): void {
  owner(
    `UPDATE clinics SET expires_at=clock_timestamp()+(${secondsFromNow}*interval '1 second') WHERE id=${q(clinicId)}`,
  );
}

export function setClinicExpiryMs(clinicId: string, msFromNow: number): string {
  return owner(
    `UPDATE clinics SET expires_at=clock_timestamp()+(${msFromNow}*interval '1 millisecond')
     WHERE id=${q(clinicId)} RETURNING expires_at::text`,
  );
}

export function isClinicSubscriptionActive(clinicId: string): boolean {
  return (
    owner(`SELECT expires_at > clock_timestamp() FROM clinics WHERE id=${q(clinicId)}`) === "t"
  );
}

export async function waitUntilDbClockAfter(
  timestampText: string,
  timeoutMs = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const passed = owner(`SELECT clock_timestamp() > ${q(timestampText)}::timestamptz`);
    if (passed === "t") return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export function renamePatient(clinicId: string, patientId: string): void {
  owner(
    `UPDATE patients SET full_name=${q(`Renamed ${randomUUID().slice(0, 8)}`)}
     WHERE clinic_id=${q(clinicId)} AND id=${q(patientId)}`,
  );
}

export function renameClinic(clinicId: string): void {
  owner(
    `UPDATE clinics SET name_en=${q(`Clinic ${randomUUID().slice(0, 8)}`)} WHERE id=${q(clinicId)}`,
  );
}

export function setClinicLogo(clinicId: string): void {
  const key = `clinic/${clinicId}/logo/${randomUUID()}`;
  owner(`UPDATE clinics SET logo_blob_key=${q(key)} WHERE id=${q(clinicId)}`);
}

export function renameBranch(clinicId: string, branchId: string): void {
  owner(
    `UPDATE branches SET name_en=${q(`Branch ${randomUUID().slice(0, 8)}`)}
     WHERE clinic_id=${q(clinicId)} AND id=${q(branchId)}`,
  );
}

export function bumpInvoiceVersion(clinicId: string, invoiceId: string): void {
  owner(
    `UPDATE invoices SET version=version+1 WHERE clinic_id=${q(clinicId)} AND id=${q(invoiceId)}`,
  );
}

export function addSecondBranch(clinicId: string): string {
  const id = randomUUID();
  owner(`INSERT INTO branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
    VALUES (${q(clinicId)},${q(id)},'synthetic-b','synthetic-b',true,clock_timestamp(),clock_timestamp())`);
  return id;
}

export function addSecondPatient(clinicId: string, branchId: string): string {
  const id = randomUUID();
  syntheticPatientSeq += 1;
  const fileNo = String(syntheticPatientSeq);
  const phone = `+9650000${String(syntheticPatientSeq).padStart(4, "0")}`;
  owner(`INSERT INTO patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,status,created_at,updated_at)
    VALUES (${q(clinicId)},${q(id)},${q(fileNo)},'synthetic-p',${q(phone)},'2000-01-01','male',
      ${q(branchId)},'active',clock_timestamp(),clock_timestamp())`);
  return id;
}

export function relinkInvoicePatient(clinicId: string, invoiceId: string, patientId: string): void {
  owner(
    `UPDATE invoices SET patient_id=${q(patientId)}
     WHERE clinic_id=${q(clinicId)} AND id=${q(invoiceId)}`,
  );
}

export function relinkInvoiceBranch(clinicId: string, invoiceId: string, branchId: string): void {
  owner(
    `UPDATE invoices SET branch_id=${q(branchId)}
     WHERE clinic_id=${q(clinicId)} AND id=${q(invoiceId)}`,
  );
}

export function admittedCount(): string {
  return owner("SELECT admitted FROM invoice_pdf_capacity");
}

/**
 * Wraps a real `Database` so the first `withTenant` commits on PostgreSQL and then throws an
 * injected error, simulating a lost `COMMIT` acknowledgement without touching the driver.
 */
export function wrapWithLostCommitAck(
  app: Database,
  injectedError: unknown,
): { db: Database; calls: () => number; thrown: () => number } {
  let calls = 0;
  let thrown = 0;
  const db = new Proxy(app, {
    get(target, prop, receiver) {
      if (prop !== "withTenant") return Reflect.get(target, prop, receiver);
      return async <T>(clinicId: string, fn: Parameters<Database["withTenant"]>[1]): Promise<T> => {
        calls += 1;
        const result = await target.withTenant(clinicId, fn);
        if (calls === 1) {
          thrown += 1;
          throw injectedError;
        }
        return result as T;
      };
    },
  });
  return { db, calls: () => calls, thrown: () => thrown };
}

/**
 * Wraps a real `Database` so when the first `withTenant` rejects before commit, it throws the
 * exact supplied transport error instead, proving non-committed errors are rethrown untouched.
 */
export function wrapWithTransportErrorOnReject(
  app: Database,
  injectedError: unknown,
): { db: Database; calls: () => number; thrown: () => number } {
  let calls = 0;
  let thrown = 0;
  const db = new Proxy(app, {
    get(target, prop, receiver) {
      if (prop !== "withTenant") return Reflect.get(target, prop, receiver);
      return async <T>(clinicId: string, fn: Parameters<Database["withTenant"]>[1]): Promise<T> => {
        calls += 1;
        try {
          return (await target.withTenant(clinicId, fn)) as T;
        } catch (error) {
          if (calls === 1) {
            thrown += 1;
            throw injectedError;
          }
          throw error;
        }
      };
    },
  });
  return { db, calls: () => calls, thrown: () => thrown };
}

/**
 * Wraps a real `Database` so the first `withTenant` fails before opening a transaction, matching
 * `withStartDeadline` under pool exhaustion, while counting any unwanted retry call.
 */
export function wrapWithStartError(
  app: Database,
  injectedError: unknown,
): { db: Database; calls: () => number; thrown: () => number } {
  let calls = 0;
  let thrown = 0;
  const db = new Proxy(app, {
    get(target, prop, receiver) {
      if (prop !== "withTenant") return Reflect.get(target, prop, receiver);
      return async <T>(clinicId: string, fn: Parameters<Database["withTenant"]>[1]): Promise<T> => {
        calls += 1;
        if (calls === 1) {
          thrown += 1;
          throw injectedError;
        }
        return (await target.withTenant(clinicId, fn)) as T;
      };
    },
  });
  return { db, calls: () => calls, thrown: () => thrown };
}

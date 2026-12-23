import { randomUUID } from "node:crypto";
import { DatabaseError, type Database } from "@eyadex/db";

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
  const fileNo = `F-${id.slice(0, 6)}`;
  owner(`INSERT INTO patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,status,created_at,updated_at)
    VALUES (${q(clinicId)},${q(id)},${q(fileNo)},'synthetic-p','+96500000000','2000-01-01','male',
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
 * Wraps a real `Database` so the first `withTenant` commits on PostgreSQL and then throws a
 * `DatabaseError`, simulating a lost `COMMIT` acknowledgement without touching the driver.
 */
export function wrapWithLostCommitAck(
  app: Database,
  injectedError: DatabaseError,
): { db: Database; thrown: () => number } {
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
  return { db, thrown: () => thrown };
}

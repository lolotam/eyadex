import { randomUUID } from "node:crypto";

import type { Sql, TransactionSql } from "postgres";
import { expect } from "vitest";

import { pdfObjectKey } from "./invoice-pdf-object-fixtures.ts";

/** Shifts `published_at` and `expires_at` together (0077:124 CHECK) and mirrors `ready_until` (0078:97-99). */
export async function shiftBundleExpiry(
  owner: Sql,
  clinicId: string,
  jobId: string,
  artifactId: string,
  shiftSeconds: number,
  readyUntilOffsetMicros = 0,
): Promise<{ mirrored: boolean; future: boolean; expiresAt: string }> {
  await owner.unsafe(
    `UPDATE invoice_pdf_artifacts
       SET published_at = published_at + ($3 * interval '1 second'),
           expires_at = expires_at + ($3 * interval '1 second')
     WHERE clinic_id = $1 AND id = $2`,
    [clinicId, artifactId, shiftSeconds],
  );
  await owner.unsafe(
    `UPDATE invoice_pdf_jobs
       SET ready_until = (SELECT a.expires_at FROM invoice_pdf_artifacts a
         WHERE a.clinic_id = $1 AND a.id = $2) + ($3 * interval '1 microsecond')
     WHERE clinic_id = $1 AND id = $4`,
    [clinicId, artifactId, readyUntilOffsetMicros, jobId],
  );
  const [check] = await owner<{ mirrored: boolean; future: boolean; expiresAt: string }[]>`
    SELECT (j.ready_until = a.expires_at) AS mirrored,
           (a.expires_at > clock_timestamp()) AS future,
           to_char(a.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "expiresAt"
      FROM invoice_pdf_jobs j
      JOIN invoice_pdf_artifacts a ON a.clinic_id = j.clinic_id AND a.id = ${artifactId}
     WHERE j.clinic_id = ${clinicId} AND j.id = ${jobId}`;
  if (check === undefined) throw new Error("bundle disappeared during shiftBundleExpiry");
  if (readyUntilOffsetMicros === 0) expect(check.mirrored).toBe(true);
  return check;
}

/** Mutates a real tracked column (0077:8-34 `pdf_display_revision_change`) and asserts +1. */
export async function bumpTrackedRevision(
  owner: Sql,
  kind: "patient" | "clinic" | "branch",
  ids: { clinicId: string; patientId?: string; branchId?: string },
): Promise<string> {
  const tag = randomUUID().slice(0, 8);
  const readRev = async () => {
    if (kind === "patient") {
      const [r] = await owner<{ rev: string }[]>`
        SELECT pdf_display_revision::text AS rev FROM patients
         WHERE clinic_id = ${ids.clinicId} AND id = ${ids.patientId!}`;
      return BigInt(r!.rev);
    }
    if (kind === "branch") {
      const [r] = await owner<{ rev: string }[]>`
        SELECT pdf_display_revision::text AS rev FROM branches
         WHERE clinic_id = ${ids.clinicId} AND id = ${ids.branchId!}`;
      return BigInt(r!.rev);
    }
    const [r] = await owner<{ rev: string }[]>`
      SELECT pdf_display_revision::text AS rev FROM clinics WHERE id = ${ids.clinicId}`;
    return BigInt(r!.rev);
  };
  const before = await readRev();
  if (kind === "patient") {
    await owner`UPDATE patients SET full_name = ${`Synthetic Patient ${tag}`}
      WHERE clinic_id = ${ids.clinicId} AND id = ${ids.patientId!}`;
  } else if (kind === "branch") {
    await owner`UPDATE branches SET name_ar = ${`فرع تجريبي ${tag}`}
      WHERE clinic_id = ${ids.clinicId} AND id = ${ids.branchId!}`;
  } else {
    await owner`UPDATE clinics SET name_ar = ${`عيادة تجريبية ${tag}`} WHERE id = ${ids.clinicId}`;
  }
  const after = await readRev();
  expect(after).toBe(before + 1n);
  return after.toString();
}

/** Moves a running job's lease into the past (`invoice_pdf_job_guard` `pdf_deadline`, 0077:218). */
export async function expireRunningLease(owner: Sql, clinicId: string, jobId: string) {
  const [row] = await owner.begin(async (tx) => {
    await tx.unsafe("ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard");
    await tx`UPDATE invoice_pdf_jobs SET lease_until = clock_timestamp() - interval '1 second'
      WHERE clinic_id = ${clinicId} AND id = ${jobId}`;
    await tx.unsafe("ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard");
    return tx<{ expired: boolean }[]>`
      SELECT (lease_until < clock_timestamp()) AS expired FROM invoice_pdf_jobs
       WHERE clinic_id = ${clinicId} AND id = ${jobId}`;
  });
  expect(row?.expired).toBe(true);
}

/** Lawful multi-attempt bundle: queued -> running(1,1) -> retry_wait -> running(2,2) -> ready (0077:221-223). */
export async function seedSecondAttemptBundle(
  owner: Sql,
  input: {
    clinicId: string;
    invoiceId: string;
    version: number;
    revision: string;
    byteLength?: number;
  },
): Promise<{ jobId: string; uploadId: string; artifactId: string; storageKey: string }> {
  const jobId = randomUUID();
  const uploadId = randomUUID();
  const artifactId = randomUUID();
  const storageKey = pdfObjectKey(input.clinicId, jobId, uploadId);
  await owner`INSERT INTO invoice_pdf_jobs
    (clinic_id, id, invoice_id, invoice_version, render_revision, status, attempt, retry_count, fence,
     clinic_slot, created_at, updated_at)
    VALUES (${input.clinicId}, ${jobId}, ${input.invoiceId}, ${input.version}, ${input.revision},
      'queued', 0, 0, 0, 1, clock_timestamp(), clock_timestamp())`;
  await owner`UPDATE invoice_pdf_jobs SET status = 'running', attempt = 1, fence = 1,
    lease_token = ${randomUUID()}, lease_until = clock_timestamp() + interval '30 seconds',
    deadline_at = clock_timestamp() + interval '60 seconds'
    WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
  await owner`UPDATE invoice_pdf_jobs SET status = 'retry_wait', retry_count = 1,
    lease_token = NULL, lease_until = NULL, deadline_at = NULL,
    next_attempt_at = clock_timestamp() + interval '30 seconds', error_code = 'lease_expired'
    WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
  await owner`UPDATE invoice_pdf_jobs SET status = 'running', attempt = 2, fence = 2,
    lease_token = ${randomUUID()}, lease_until = clock_timestamp() + interval '30 seconds',
    deadline_at = clock_timestamp() + interval '60 seconds', next_attempt_at = NULL
    WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
  await owner`INSERT INTO invoice_pdf_upload_attempts
    (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
    VALUES (${input.clinicId}, ${uploadId}, ${jobId}, 2, 2, 'allocated', ${storageKey},
      clock_timestamp() + interval '20 seconds', clock_timestamp(), clock_timestamp())`;
  await owner`INSERT INTO invoice_pdf_artifacts
    (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
    VALUES (${input.clinicId}, ${artifactId}, ${jobId}, ${uploadId}, 'ready', 1,
      ${input.byteLength ?? 1024}, clock_timestamp(), clock_timestamp() + interval '24 hours')`;
  await owner`UPDATE invoice_pdf_jobs SET status = 'ready', clinic_slot = NULL,
    lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
    ready_until = (SELECT a.expires_at FROM invoice_pdf_artifacts a
      WHERE a.clinic_id = ${input.clinicId} AND a.id = ${artifactId})
    WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
  await owner`UPDATE invoice_pdf_upload_attempts SET state = 'published', writer_stopped_at = clock_timestamp()
    WHERE clinic_id = ${input.clinicId} AND id = ${uploadId}`;
  const [readBack] = await owner<{ attempt: number; fence: string; status: string }[]>`
    SELECT attempt, fence::text AS fence, status FROM invoice_pdf_jobs
     WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
  expect(readBack).toEqual({ attempt: 2, fence: "2", status: "ready" });
  return { jobId, uploadId, artifactId, storageKey };
}

/** Cancels an appointment with `cancel_reason` (`appointments_cancelled_check`, 0043:37-38). */
export async function cancelAppointment(owner: Sql, clinicId: string, appointmentId: string) {
  await owner`UPDATE appointments SET status = 'cancelled', cancel_reason = 'patient_cancelled',
    updated_at = clock_timestamp() WHERE clinic_id = ${clinicId} AND id = ${appointmentId}`;
  const [row] = await owner<{ status: string; cancel_reason: string | null }[]>`
    SELECT status, cancel_reason FROM appointments WHERE clinic_id = ${clinicId} AND id = ${appointmentId}`;
  expect(row).toEqual({ status: "cancelled", cancel_reason: "patient_cancelled" });
}

/** Inserts a draft visit row (0047 `visits` FK + PK) and reads back its status. */
export async function insertDraftVisit(
  owner: Sql,
  clinicId: string,
  branchId: string,
  patientId: string,
  providerMembershipId: string,
): Promise<string> {
  const id = randomUUID();
  await owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
    status, started_at, created_at, updated_at)
    VALUES (${clinicId}, ${id}, ${branchId}, ${patientId}, ${providerMembershipId},
      'draft', clock_timestamp(), clock_timestamp(), clock_timestamp())`;
  const [row] = await owner<{ status: string }[]>`
    SELECT status FROM visits WHERE clinic_id = ${clinicId} AND id = ${id}`;
  expect(row?.status).toBe("draft");
  return id;
}

/** Adjusts `invoices.version` (`CHECK (version >= 1)`, 0060:136) and asserts the new version. */
export async function bumpInvoiceVersion(
  owner: Sql,
  clinicId: string,
  invoiceId: string,
  delta: number,
) {
  const [before] = await owner<{ version: number }[]>`
    SELECT version FROM invoices WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  await owner`UPDATE invoices SET version = version + ${delta}
    WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  const [after] = await owner<{ version: number }[]>`
    SELECT version FROM invoices WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  expect(after?.version).toBe(before!.version + delta);
  return after!.version;
}

/** Voids an invoice with `void_reason` (`invoices_void_check`, 0060:145-147). */
export async function voidInvoiceDirectly(
  owner: Sql,
  clinicId: string,
  invoiceId: string,
  reason = "synthetic void for download test",
) {
  await owner`UPDATE invoices SET status = 'void', voided_at = clock_timestamp(),
    void_reason = ${reason}, version = version + 1 WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  const [row] = await owner<{ status: string; void_reason: string | null }[]>`
    SELECT status, void_reason FROM invoices WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  expect(row).toEqual({ status: "void", void_reason: reason });
}

/** Sets `invoices.number` (`invoices_number_unique`, 0060:143) and reads it back. */
export async function setInvoiceNumber(
  owner: Sql,
  clinicId: string,
  invoiceId: string,
  number: string,
) {
  await owner`UPDATE invoices SET number = ${number} WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  const [row] = await owner<{ number: string }[]>`
    SELECT number FROM invoices WHERE clinic_id = ${clinicId} AND id = ${invoiceId}`;
  expect(row?.number).toBe(number);
}

/** Marks a ready job `superseded` (`invoice_pdf_jobs` status/ready_until CHECK, 0077:62-72). */
export async function supersedeJob(owner: Sql, clinicId: string, jobId: string) {
  await owner`UPDATE invoice_pdf_jobs SET status = 'superseded', ready_until = NULL,
    error_code = 'superseded' WHERE clinic_id = ${clinicId} AND id = ${jobId}`;
  const [row] = await owner<{ status: string; ready_until: string | null }[]>`
    SELECT status, ready_until::text FROM invoice_pdf_jobs WHERE clinic_id = ${clinicId} AND id = ${jobId}`;
  expect(row).toEqual({ status: "superseded", ready_until: null });
}

/** Moves an artifact to `expired` or `deleting` (`invoice_pdf_lifecycle_guard`, 0078:118-132). */
export async function setArtifactState(
  owner: Sql | TransactionSql,
  clinicId: string,
  artifactId: string,
  state: "expired" | "deleting",
) {
  await (owner as Sql)`UPDATE invoice_pdf_artifacts SET state = ${state}
    WHERE clinic_id = ${clinicId} AND id = ${artifactId}`;
  const [row] = await (owner as Sql)<{ state: string }[]>`
    SELECT state FROM invoice_pdf_artifacts WHERE clinic_id = ${clinicId} AND id = ${artifactId}`;
  expect(row?.state).toBe(state);
}

/** Mirrors `PgPdfExpiryStore.expire` (job then artifact, two statements) with a read-back. */
export async function expireJobBundle(
  owner: Sql | TransactionSql,
  input: {
    clinicId: string;
    jobId: string;
    uploadId: string;
    artifactId: string;
    expiresAt: string;
  },
) {
  const jobRows = await (owner as Sql)<{ id: string }[]>`
    UPDATE invoice_pdf_jobs
       SET status = 'expired', ready_until = NULL, cleanup_due_at = clock_timestamp()
     WHERE clinic_id = ${input.clinicId} AND id = ${input.jobId}
       AND status = 'ready' AND ready_until = ${input.expiresAt}::text::timestamptz
     RETURNING id`;
  expect(jobRows).toHaveLength(1);
  const artifactRows = await (owner as Sql)<{ id: string }[]>`
    UPDATE invoice_pdf_artifacts
       SET state = 'expired'
     WHERE clinic_id = ${input.clinicId} AND job_id = ${input.jobId} AND id = ${input.artifactId}
       AND state = 'ready' AND upload_id = ${input.uploadId}
     RETURNING id`;
  expect(artifactRows).toHaveLength(1);
  const [job] = await (owner as Sql)<
    { status: string; ready_until: string | null; cleanup_due: boolean }[]
  >`SELECT status, ready_until::text, (cleanup_due_at IS NOT NULL) AS cleanup_due
      FROM invoice_pdf_jobs WHERE clinic_id = ${input.clinicId} AND id = ${input.jobId}`;
  const [artifact] = await (owner as Sql)<{ state: string }[]>`
    SELECT state FROM invoice_pdf_artifacts
     WHERE clinic_id = ${input.clinicId} AND id = ${input.artifactId}`;
  expect(job).toEqual({ status: "expired", ready_until: null, cleanup_due: true });
  expect(artifact).toEqual({ state: "expired" });
}

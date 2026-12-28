import { randomUUID } from "node:crypto";

import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import { seedCleanupArtifact, seedCleanupUpload } from "./pdf-cleanup-fixtures.ts";
import { owner, q } from "./pdf-job-fixtures.ts";

let scanVersion = 5_000;

function nextScanVersion(): number {
  scanVersion += 1;
  return scanVersion;
}

export type NonTerminalStatus = "queued" | "running" | "retry_wait" | "ready";
export type TerminalStatus = "failed" | "cancelled" | "superseded" | "expired";

/**
 * Seeds a job in any non-terminal status using the first free clinic slot when active.
 * Callers keep the slot clean through `cancelSyntheticActiveJobs` in `beforeEach`/`afterAll`.
 */
export function seedNonTerminalJob(
  clinicId: string,
  invoiceId: string,
  status: NonTerminalStatus,
  options: { attempt?: number; fence?: number; jobId?: string } = {},
): string {
  const jobId = options.jobId ?? randomUUID();
  const attempt = options.attempt ?? (status === "running" || status === "retry_wait" ? 2 : 0);
  const fence = options.fence ?? attempt;
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    VALUES (${q(clinicId)},${q(jobId)},${q(invoiceId)},${nextScanVersion()},'typst:1:1:1','queued',0,0,0,
      (SELECT s FROM generate_series(1,10) AS s
       WHERE NOT EXISTS (
         SELECT 1 FROM invoice_pdf_jobs x
         WHERE x.clinic_id=${q(clinicId)} AND x.clinic_slot=s
       ) ORDER BY s LIMIT 1),
      clock_timestamp(),clock_timestamp())`);
  if (status === "running") {
    owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
      UPDATE invoice_pdf_jobs SET status='running',attempt=${attempt},retry_count=1,fence=${fence},
        lease_token=${q(randomUUID())}::uuid,lease_until=clock_timestamp()+interval '30 seconds',
        deadline_at=clock_timestamp()+interval '30 seconds',next_attempt_at=NULL,
        cleanup_due_at=NULL,error_code=NULL
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
      ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  } else if (status === "retry_wait") {
    owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
      UPDATE invoice_pdf_jobs SET status='retry_wait',attempt=${attempt},retry_count=1,fence=${fence},
        lease_token=NULL,lease_until=NULL,deadline_at=NULL,
        next_attempt_at=clock_timestamp()+interval '1 hour',error_code='lease_expired',
        cleanup_due_at=NULL
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
      ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  } else if (status === "ready") {
    owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
      UPDATE invoice_pdf_jobs SET status='ready',attempt=1,fence=1,lease_token=NULL,
        lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,
        ready_until=clock_timestamp()+interval '24 hours',cleanup_due_at=NULL,error_code=NULL
      WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
      ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  }
  return jobId;
}

/** Seeds a terminal job with a caller-supplied UUID and explicit cleanup marker (or null). */
export function seedTerminalJobWithId(
  clinicId: string,
  invoiceId: string,
  jobId: string,
  status: TerminalStatus = "failed",
  options: { cleanupDueAt?: string | null; cleanupDueInSeconds?: number } = {},
): string {
  const dueExpr =
    options.cleanupDueAt !== undefined && options.cleanupDueAt !== null
      ? `${q(options.cleanupDueAt)}::timestamptz`
      : options.cleanupDueInSeconds !== undefined
        ? `clock_timestamp()+(${options.cleanupDueInSeconds}*interval '1 second')`
        : "NULL";
  const errorCode =
    status === "expired"
      ? "NULL"
      : status === "cancelled"
        ? "'cancelled'"
        : status === "superseded"
          ? "'superseded'"
          : "'store_unavailable'";
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    VALUES (${q(clinicId)},${q(jobId)},${q(invoiceId)},${nextScanVersion()},'typst:1:1:1','queued',0,0,0,
      (SELECT s FROM generate_series(1,10) AS s
       WHERE NOT EXISTS (
         SELECT 1 FROM invoice_pdf_jobs x
         WHERE x.clinic_id=${q(clinicId)} AND x.clinic_slot=s
       ) ORDER BY s LIMIT 1),
      clock_timestamp(),clock_timestamp());
    ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    UPDATE invoice_pdf_jobs SET status=${q(status)},attempt=1,fence=1,lease_token=NULL,
      lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,ready_until=NULL,
      cleanup_due_at=${dueExpr},error_code=${errorCode}
    WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  return jobId;
}

/**
 * Seeds an upload row with an exact UUID and optional absolute `cleanup_due_at` / `created_at`
 * so ordering tie-breaks and `oldestUnprovenAt` can be asserted deterministically.
 */
export function seedUploadWithExactId(
  clinicId: string,
  jobId: string,
  uploadId: string,
  options: {
    attempt: number;
    fence?: number;
    state: PdfUploadState;
    writerStopped?: boolean;
    cleanupDueAt?: string | null;
    deadlineInSeconds?: number;
    createdAt?: string;
    artifactState?: PdfArtifactState | null;
  },
): string {
  const fence = options.fence ?? options.attempt;
  const deadline = options.deadlineInSeconds ?? -60;
  const stopped =
    options.writerStopped ??
    (options.state === "uploaded" ||
      options.state === "published" ||
      options.state === "deleting" ||
      options.state === "deleted");
  const dueExpr =
    options.cleanupDueAt === undefined || options.cleanupDueAt === null
      ? "NULL"
      : `${q(options.cleanupDueAt)}::timestamptz`;
  const key = `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
  const targetArtifact = options.artifactState ?? null;

  owner(`ALTER TABLE invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_guard;
    INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,state,storage_key,
      upload_deadline_at,created_at,updated_at)
    VALUES (${q(clinicId)},${q(uploadId)},${q(jobId)},${options.attempt},${fence},'allocated',${q(key)},
      clock_timestamp()+(${deadline}*interval '1 second'),clock_timestamp(),clock_timestamp());
    ALTER TABLE invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_guard;`);

  if (options.state === "deleting" || options.state === "deleted") {
    owner(`UPDATE invoice_pdf_upload_attempts
      SET state='published', writer_stopped_at=clock_timestamp()
      WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)}`);
    if (targetArtifact !== null) {
      seedCleanupArtifact(clinicId, jobId, uploadId, { state: targetArtifact });
    }
    owner(`UPDATE invoice_pdf_upload_attempts
      SET state=${q(options.state)}, cleanup_due_at=${dueExpr}
      WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)}`);
  } else {
    owner(`UPDATE invoice_pdf_upload_attempts
      SET state=${q(options.state)},
        writer_stopped_at=${stopped ? "clock_timestamp()" : "NULL"},
        cleanup_due_at=${dueExpr}
      WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)}`);
    if (targetArtifact !== null) {
      seedCleanupArtifact(clinicId, jobId, uploadId, { state: targetArtifact });
    }
  }

  if (options.createdAt !== undefined) {
    owner(`ALTER TABLE invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_clock;
      UPDATE invoice_pdf_upload_attempts SET created_at=${q(options.createdAt)}::timestamptz
      WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)};
      ALTER TABLE invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_clock;`);
  }
  return uploadId;
}

/** Seeds an upload and optional artifact in safe trigger order on any job. */
export function seedUploadAndArtifact(
  clinicId: string,
  jobId: string,
  options: {
    attempt: number;
    fence?: number;
    state: PdfUploadState;
    writerStopped: boolean;
    cleanupDueInSeconds?: number | null;
    deadlineInSeconds?: number;
    artifactState?: PdfArtifactState | null;
  },
): string {
  const uploadId = seedCleanupUpload(clinicId, jobId, {
    attempt: options.attempt,
    state:
      options.state === "deleting" || options.state === "deleted" ? "published" : options.state,
    writerStopped: options.writerStopped,
    ...(options.fence === undefined ? {} : { fence: options.fence }),
    ...(options.cleanupDueInSeconds === undefined
      ? {}
      : { cleanupDueInSeconds: options.cleanupDueInSeconds }),
    ...(options.deadlineInSeconds === undefined
      ? {}
      : { deadlineInSeconds: options.deadlineInSeconds }),
  });
  if (options.artifactState !== undefined && options.artifactState !== null) {
    seedCleanupArtifact(clinicId, jobId, uploadId, { state: options.artifactState });
  }
  if (options.state === "deleting" || options.state === "deleted") {
    const dueExpr =
      options.cleanupDueInSeconds === undefined || options.cleanupDueInSeconds === null
        ? "NULL"
        : `clock_timestamp()+(${options.cleanupDueInSeconds}*interval '1 second')`;
    owner(`UPDATE invoice_pdf_upload_attempts
      SET state=${q(options.state)}, cleanup_due_at=${dueExpr}
      WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)}`);
  }
  return uploadId;
}

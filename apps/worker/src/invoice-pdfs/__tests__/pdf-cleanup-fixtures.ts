import { randomUUID } from "node:crypto";

import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfBlobStore } from "../ports/pdf-blob-store.ts";
import { owner, ownerJson, q, type World } from "./pdf-job-fixtures.ts";

let cleanupVersion = 1_000;

function nextVersion(): number {
  cleanupVersion += 1;
  return cleanupVersion;
}

export interface FullJobRow {
  readonly id: string;
  readonly status: string;
  readonly attempt: number;
  readonly retry_count: number;
  readonly fence: string;
  readonly lease_token: string | null;
  readonly lease_until: string | null;
  readonly deadline_at: string | null;
  readonly next_attempt_at: string | null;
  readonly clinic_slot: number | null;
  readonly ready_until: string | null;
  readonly cleanup_due_at: string | null;
  readonly error_code: string | null;
  readonly updated_at: string;
}

export interface FullUploadRow {
  readonly id: string;
  readonly job_id: string;
  readonly attempt: number;
  readonly fence: string;
  readonly state: PdfUploadState;
  readonly storage_key: string;
  readonly upload_deadline_at: string;
  readonly writer_stopped_at: string | null;
  readonly cleanup_due_at: string | null;
  readonly deleted_at: string | null;
  readonly terminal_at: string | null;
  readonly updated_at: string;
}

export interface FullArtifactRow {
  readonly id: string;
  readonly job_id: string;
  readonly upload_id: string;
  readonly state: PdfArtifactState;
  readonly published_at: string;
  readonly expires_at: string;
  readonly deleted_at: string | null;
}

/** Inserts a queued job then transitions it to the requested terminal status so capacity stays zero. */
export function seedTerminalJob(
  clinicId: string,
  invoiceId: string,
  status: "failed" | "cancelled" | "superseded" | "expired" = "failed",
  options: { cleanupDueInSeconds?: number | null; attempt?: number; fence?: number } = {},
): string {
  const jobId = randomUUID();
  const attempt = options.attempt ?? 1;
  const fence = options.fence ?? attempt;
  const errorCode =
    status === "expired"
      ? "NULL"
      : status === "cancelled"
        ? "'cancelled'"
        : status === "superseded"
          ? "'superseded'"
          : "'store_unavailable'";
  const dueExpr =
    options.cleanupDueInSeconds === null
      ? "NULL"
      : `clock_timestamp()+(${options.cleanupDueInSeconds ?? -60}*interval '1 second')`;
  owner(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
      attempt,retry_count,fence,clinic_slot,created_at,updated_at)
    VALUES (${q(clinicId)},${q(jobId)},${q(invoiceId)},${nextVersion()},'typst:1:1:1','queued',0,0,0,
      (SELECT s FROM generate_series(1,10) AS s
       WHERE NOT EXISTS (
         SELECT 1 FROM invoice_pdf_jobs x
         WHERE x.clinic_id=${q(clinicId)} AND x.clinic_slot=s
       ) ORDER BY s LIMIT 1),
      clock_timestamp(),clock_timestamp());
    ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    UPDATE invoice_pdf_jobs SET status=${q(status)},attempt=${attempt},fence=${fence},
      lease_token=NULL,lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,clinic_slot=NULL,
      ready_until=NULL,cleanup_due_at=${dueExpr},error_code=${errorCode}
    WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  return jobId;
}

/** Seeds an upload attempt with the exact state, writer-stop stamp and clocks requested. */
export function seedCleanupUpload(
  clinicId: string,
  jobId: string,
  options: {
    attempt?: number;
    fence?: number;
    state: PdfUploadState;
    writerStopped?: boolean;
    cleanupDueInSeconds?: number | null;
    deadlineInSeconds?: number;
  },
): string {
  const uploadId = randomUUID();
  const attempt = options.attempt ?? 1;
  const fence = options.fence ?? attempt;
  const deadline = options.deadlineInSeconds ?? 30;
  const stopped =
    options.writerStopped ??
    (options.state === "uploaded" ||
      options.state === "published" ||
      options.state === "deleting" ||
      options.state === "deleted");
  const dueExpr =
    options.cleanupDueInSeconds === undefined || options.cleanupDueInSeconds === null
      ? "NULL"
      : `clock_timestamp()+(${options.cleanupDueInSeconds}*interval '1 second')`;
  const stoppedExpr = stopped ? "clock_timestamp()" : "NULL";
  const key = `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
  owner(`ALTER TABLE invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_guard;
    INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,state,storage_key,
      upload_deadline_at,created_at,updated_at)
    VALUES (${q(clinicId)},${q(uploadId)},${q(jobId)},${attempt},${fence},'allocated',${q(key)},
      clock_timestamp()+(${deadline}*interval '1 second'),clock_timestamp(),clock_timestamp());
    ALTER TABLE invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_guard;
    UPDATE invoice_pdf_upload_attempts SET state=${q(options.state)},
      writer_stopped_at=${stoppedExpr},cleanup_due_at=${dueExpr}
    WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)};`);
  return uploadId;
}

/** Seeds an artifact as ready, moves it to the target state and optionally shifts its 24h expiry. */
export function seedCleanupArtifact(
  clinicId: string,
  jobId: string,
  uploadId: string,
  options: { state?: PdfArtifactState; expiresInSeconds?: number } = {},
): { artifactId: string; expiresAt: string } {
  const artifactId = randomUUID();
  const state = options.state ?? "ready";
  owner(`INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,cipher_key_version,
      byte_length,published_at,expires_at)
    VALUES (${q(clinicId)},${q(artifactId)},${q(jobId)},${q(uploadId)},'ready',1,1024,
      clock_timestamp(),clock_timestamp()+interval '24 hours')`);
  if (options.expiresInSeconds !== undefined) {
    owner(`WITH t AS (
        SELECT clock_timestamp()+(${options.expiresInSeconds}*interval '1 second') AS exp
      )
      UPDATE invoice_pdf_artifacts a
      SET published_at=t.exp-interval '24 hours', expires_at=t.exp
      FROM t
      WHERE a.clinic_id=${q(clinicId)} AND a.id=${q(artifactId)}`);
  }
  if (state === "expired") {
    owner(
      `UPDATE invoice_pdf_artifacts SET state='expired' WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)}`,
    );
  } else if (state === "deleting") {
    owner(
      `UPDATE invoice_pdf_artifacts SET state='expired' WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)};
       UPDATE invoice_pdf_artifacts SET state='deleting' WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)}`,
    );
  } else if (state === "deleted") {
    owner(
      `UPDATE invoice_pdf_artifacts SET state='expired' WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)};
       UPDATE invoice_pdf_artifacts SET state='deleting' WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)};
       UPDATE invoice_pdf_artifacts SET state='deleted' WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)}`,
    );
  }
  const expiresAt = owner(
    `SELECT expires_at::text FROM invoice_pdf_artifacts WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)}`,
  );
  return { artifactId, expiresAt };
}

export interface SeededArtifactBundle {
  readonly clinicId: string;
  readonly jobId: string;
  readonly uploadId: string;
  readonly artifactId: string;
  readonly storageKey: string;
  readonly expiresAt: string;
}

/** Seeds a job, upload and artifact bundle suitable for expiry or retirement tests. */
export function seedReadyBundle(
  world: World,
  options: {
    otherClinic?: boolean;
    expiresInSeconds?: number;
    jobStatus?: "ready" | "superseded" | "failed" | "cancelled" | "expired";
    mirrorOffsetSeconds?: number;
    uploadState?: PdfUploadState;
    artifactState?: PdfArtifactState;
    cleanupDueInSeconds?: number | null;
  } = {},
): SeededArtifactBundle {
  const clinicId = options.otherClinic === true ? world.otherClinicId : world.clinicId;
  const invoiceId = options.otherClinic === true ? world.otherInvoiceId : world.invoiceId;
  const jobId = seedTerminalJob(clinicId, invoiceId, "cancelled", { cleanupDueInSeconds: null });
  const uploadId = seedCleanupUpload(clinicId, jobId, {
    state: options.uploadState ?? "published",
    writerStopped: true,
    cleanupDueInSeconds: null,
  });
  const { artifactId, expiresAt } = seedCleanupArtifact(clinicId, jobId, uploadId, {
    state: options.artifactState ?? "ready",
    expiresInSeconds: options.expiresInSeconds ?? -60,
  });
  const status = options.jobStatus ?? "ready";
  const readyExpr =
    status === "ready"
      ? `${q(expiresAt)}::timestamptz+(${options.mirrorOffsetSeconds ?? 0}*interval '1 second')`
      : "NULL";
  const dueExpr =
    options.cleanupDueInSeconds === undefined || options.cleanupDueInSeconds === null
      ? "NULL"
      : `clock_timestamp()+(${options.cleanupDueInSeconds}*interval '1 second')`;
  const errorCode =
    status === "superseded"
      ? "'superseded'"
      : status === "cancelled"
        ? "'cancelled'"
        : status === "failed"
          ? "'store_unavailable'"
          : "NULL";
  owner(`ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    UPDATE invoice_pdf_jobs SET status=${q(status)},ready_until=${readyExpr},
      cleanup_due_at=${dueExpr},error_code=${errorCode}
    WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)};
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;`);
  const storageKey = `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
  return { clinicId, jobId, uploadId, artifactId, storageKey, expiresAt };
}

export function readFullJob(clinicId: string, jobId: string): FullJobRow {
  return ownerJson<FullJobRow[]>(`SELECT id::text,status,attempt,retry_count,fence::text,
    lease_token::text,lease_until::text,deadline_at::text,next_attempt_at::text,clinic_slot,
    ready_until::text,cleanup_due_at::text,error_code,updated_at::text
    FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)} AND id=${q(jobId)}`)[0]!;
}

export function readFullUpload(clinicId: string, uploadId: string): FullUploadRow {
  return ownerJson<FullUploadRow[]>(`SELECT id::text,job_id::text,attempt,fence::text,state,
    storage_key,upload_deadline_at::text,writer_stopped_at::text,cleanup_due_at::text,
    deleted_at::text,terminal_at::text,updated_at::text
    FROM invoice_pdf_upload_attempts WHERE clinic_id=${q(clinicId)} AND id=${q(uploadId)}`)[0]!;
}

export function readFullArtifact(clinicId: string, artifactId: string): FullArtifactRow {
  return ownerJson<FullArtifactRow[]>(`SELECT id::text,job_id::text,upload_id::text,state,
    published_at::text,expires_at::text,deleted_at::text
    FROM invoice_pdf_artifacts WHERE clinic_id=${q(clinicId)} AND id=${q(artifactId)}`)[0]!;
}

export interface FakeBlobStore extends PdfBlobStore {
  readonly objects: Set<string>;
  readonly deletes: string[];
  readonly existsCalls: string[];
  onDelete?: (key: string, signal: AbortSignal) => Promise<void> | void;
  onExists?: (key: string, signal: AbortSignal) => Promise<boolean> | boolean;
}

export function makeFakeBlobs(initialKeys: readonly string[] = []): FakeBlobStore {
  const objects = new Set(initialKeys);
  const deletes: string[] = [];
  const existsCalls: string[] = [];
  const store: FakeBlobStore = {
    objects,
    deletes,
    existsCalls,
    async put() {
      throw new Error("unexpected put");
    },
    async delete(key, signal) {
      deletes.push(key);
      if (store.onDelete) {
        await store.onDelete(key, signal);
        return;
      }
      objects.delete(key);
    },
    async exists(key, signal) {
      existsCalls.push(key);
      if (store.onExists) return store.onExists(key, signal);
      return objects.has(key);
    },
  };
  return store;
}

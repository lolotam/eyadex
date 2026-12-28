import { randomUUID } from "node:crypto";

import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import type { SeededArtifactBundle } from "./pdf-cleanup-fixtures.ts";
import { owner, q, type World } from "./pdf-job-fixtures.ts";

let batchVersion = 100_000;

function nextBatchVersion(): number {
  batchVersion += 1;
  return batchVersion;
}

export interface ReadyBundleSpec {
  readonly artifactId?: string;
  readonly jobId?: string;
  readonly uploadId?: string;
  readonly expiresInSeconds?: number;
  readonly expiresAt?: string;
  readonly jobStatus?: "ready" | "superseded" | "failed" | "cancelled" | "expired";
  readonly mirrorOffsetSeconds?: number;
  readonly uploadState?: PdfUploadState;
  readonly artifactState?: PdfArtifactState;
  readonly cleanupDueInSeconds?: number | null;
}

export interface SeedReadyBundlesOptions {
  readonly otherClinic?: boolean;
}

interface PreparedBundle {
  readonly jobId: string;
  readonly uploadId: string;
  readonly artifactId: string;
  readonly invoiceVersion: number;
  readonly status: "ready" | "superseded" | "failed" | "cancelled" | "expired";
  readonly uploadState: PdfUploadState;
  readonly artifactState: PdfArtifactState;
  readonly expExpr: string;
  readonly mirrorOffsetSeconds: number;
  readonly dueExpr: string;
  readonly errorCode: string;
  readonly storageKey: string;
}

function errorCodeSql(status: PreparedBundle["status"]): string {
  if (status === "superseded") return "'superseded'";
  if (status === "cancelled") return "'cancelled'";
  if (status === "failed") return "'store_unavailable'";
  return "NULL";
}

function prepareBundle(clinicId: string, spec: ReadyBundleSpec): PreparedBundle {
  const jobId = spec.jobId ?? randomUUID();
  const uploadId = spec.uploadId ?? randomUUID();
  const artifactId = spec.artifactId ?? randomUUID();
  const status = spec.jobStatus ?? "ready";
  const expExpr =
    spec.expiresAt !== undefined
      ? `${q(spec.expiresAt)}::timestamptz`
      : `clock_timestamp()+(${spec.expiresInSeconds ?? -60}*interval '1 second')`;
  const dueExpr =
    spec.cleanupDueInSeconds === undefined || spec.cleanupDueInSeconds === null
      ? "NULL::timestamptz"
      : `clock_timestamp()+(${spec.cleanupDueInSeconds}*interval '1 second')`;
  return {
    jobId,
    uploadId,
    artifactId,
    invoiceVersion: nextBatchVersion(),
    status,
    uploadState: spec.uploadState ?? "published",
    artifactState: spec.artifactState ?? "ready",
    expExpr,
    mirrorOffsetSeconds: spec.mirrorOffsetSeconds ?? 0,
    dueExpr,
    errorCode: errorCodeSql(status),
    storageKey: `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`,
  };
}

function idList(ids: readonly string[]): string {
  return ids.map(q).join(",");
}

/**
 * Seeds N bundles of one clinic in a single `owner()` transaction, matching the end state of N
 * calls to `seedReadyBundle`. All trigger disables are paired with enables in the same atomic
 * transaction so a failure rolls back both data and trigger state.
 */
export function seedReadyBundles(
  world: World,
  specs: readonly ReadyBundleSpec[],
  options: SeedReadyBundlesOptions = {},
): SeededArtifactBundle[] {
  if (specs.length === 0) return [];
  const clinicId = options.otherClinic === true ? world.otherClinicId : world.clinicId;
  const invoiceId = options.otherClinic === true ? world.otherInvoiceId : world.invoiceId;
  const rows = specs.map((spec) => prepareBundle(clinicId, spec));

  const jobValues = rows
    .map(
      (r) =>
        `(${q(clinicId)},${q(r.jobId)},${q(invoiceId)},${r.invoiceVersion},'typst:1:1:1','cancelled',1,0,1,NULL,NULL,NULL,'cancelled',clock_timestamp(),clock_timestamp())`,
    )
    .join(",");

  const uploadValues = rows
    .map(
      (r) =>
        `(${q(clinicId)},${q(r.uploadId)},${q(r.jobId)},1,1,'allocated',${q(r.storageKey)},clock_timestamp()+interval '30 seconds',clock_timestamp(),clock_timestamp())`,
    )
    .join(",");

  const uploadStateValues = rows
    .map((r) => `(${q(r.uploadId)}::uuid,${q(r.uploadState)})`)
    .join(",");

  const artifactValues = rows
    .map(
      (r) =>
        `(${q(clinicId)},${q(r.artifactId)},${q(r.jobId)},${q(r.uploadId)},'ready',1,1024,clock_timestamp(),clock_timestamp()+interval '24 hours')`,
    )
    .join(",");

  const artifactExpValues = rows.map((r) => `(${q(r.artifactId)}::uuid,${r.expExpr})`).join(",");

  const finalJobValues = rows
    .map(
      (r) =>
        `(${q(r.jobId)}::uuid,${q(r.artifactId)}::uuid,${q(r.status)},${r.mirrorOffsetSeconds},${r.dueExpr},${r.errorCode}::text)`,
    )
    .join(",");

  const expiredIds = rows.filter((r) => r.artifactState !== "ready").map((r) => r.artifactId);
  const deletingIds = rows
    .filter((r) => r.artifactState === "deleting" || r.artifactState === "deleted")
    .map((r) => r.artifactId);
  const deletedIds = rows.filter((r) => r.artifactState === "deleted").map((r) => r.artifactId);

  const stateUpdates = [
    expiredIds.length > 0
      ? `UPDATE invoice_pdf_artifacts SET state='expired' WHERE clinic_id=${q(clinicId)} AND id IN (${idList(expiredIds)});`
      : "",
    deletingIds.length > 0
      ? `UPDATE invoice_pdf_artifacts SET state='deleting' WHERE clinic_id=${q(clinicId)} AND id IN (${idList(deletingIds)});`
      : "",
    deletedIds.length > 0
      ? `UPDATE invoice_pdf_artifacts SET state='deleted' WHERE clinic_id=${q(clinicId)} AND id IN (${idList(deletedIds)});`
      : "",
  ]
    .filter(Boolean)
    .join("\n    ");

  const sql = `ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_guard;
    INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,render_revision,status,
        attempt,retry_count,fence,clinic_slot,ready_until,cleanup_due_at,error_code,created_at,updated_at)
      VALUES ${jobValues};
    ALTER TABLE invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_guard;
    INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,state,storage_key,
        upload_deadline_at,created_at,updated_at)
      VALUES ${uploadValues};
    ALTER TABLE invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_guard;
    UPDATE invoice_pdf_upload_attempts u
      SET state=v.state, writer_stopped_at=clock_timestamp(), cleanup_due_at=NULL
      FROM (VALUES ${uploadStateValues}) AS v(id,state)
      WHERE u.clinic_id=${q(clinicId)} AND u.id=v.id;
    INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,cipher_key_version,
        byte_length,published_at,expires_at)
      VALUES ${artifactValues};
    UPDATE invoice_pdf_artifacts a
      SET published_at=v.exp-interval '24 hours', expires_at=v.exp
      FROM (VALUES ${artifactExpValues}) AS v(id,exp)
      WHERE a.clinic_id=${q(clinicId)} AND a.id=v.id;
    ${stateUpdates}
    UPDATE invoice_pdf_jobs j
      SET status=v.status,
        ready_until=CASE WHEN v.status='ready'
          THEN a.expires_at+(v.mirror_offset*interval '1 second') ELSE NULL END,
        cleanup_due_at=v.cleanup_due_at,
        error_code=v.error_code
      FROM (VALUES ${finalJobValues}) AS v(job_id,artifact_id,status,mirror_offset,cleanup_due_at,error_code)
      JOIN invoice_pdf_artifacts a ON a.clinic_id=${q(clinicId)} AND a.id=v.artifact_id
      WHERE j.clinic_id=${q(clinicId)} AND j.id=v.job_id;
    ALTER TABLE invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_guard;
    SELECT coalesce(json_agg(r), '[]') FROM (
      SELECT id::text, expires_at::text
      FROM invoice_pdf_artifacts
      WHERE clinic_id=${q(clinicId)} AND id IN (${idList(rows.map((r) => r.artifactId))})
    ) r;`;

  const parsed = JSON.parse(owner(sql) || "[]") as { id: string; expires_at: string }[];
  const expiresById = new Map(parsed.map((row) => [row.id, row.expires_at]));

  return rows.map((r) => ({
    clinicId,
    jobId: r.jobId,
    uploadId: r.uploadId,
    artifactId: r.artifactId,
    storageKey: r.storageKey,
    expiresAt: expiresById.get(r.artifactId)!,
  }));
}

import { sql, type Database, type IdGenerator, type Tx } from "@eyadex/db";

import { pdfArtifactByteLength } from "../domain/pdf-artifact.ts";
import { pdfReadyUntil } from "../domain/pdf-publication.ts";
import type { PdfFenceAnswer } from "../ports/pdf-job-store.ts";
import type { PdfPublication, PdfUploadFence } from "../ports/pdf-artifact-ledger.ts";

class PdfPublishMiss extends Error {}

/** طلب نشر واحد: سياج المحاولة، معرّفها، وما بيتسجّل مع الأثر. */
interface PdfPublishRequest {
  readonly fence: PdfUploadFence;
  readonly uploadId: string;
  readonly publication: PdfPublication;
}

/** ما الأثر المنشور بيسجّله، محسوب من الـdomain قبل ما المعاملة تفتح. */
interface PdfArtifactPayload {
  readonly artifactId: string;
  readonly cipherKeyVersion: number;
  readonly byteLength: number;
}

/**
 * ينشر أثر PDF لمهمة شغّالة: الأثر `ready`، والمحاولة `published`، والمهمة `ready`.
 *
 * الخطوات الخمسة في معاملة واحدة، وأي خطوة ما ترجّعش صف بترمي `PdfPublishMiss` فالمعاملة كلها
 * بترجع، والرد بيتبني من إعادة قراءة في معاملة جديدة. الأثر بيتسجّل في الخطوة التالتة قبل ما
 * المحاولة والمهمة يتحركوا، فقيد `invoice_pdf_one_ready` والحراسات هي اللي بتفرض إن التلاتة
 * بيتحركوا مع بعض.
 *
 * @param db قاعدة البيانات
 * @param ids مولّد المعرّفات
 * @param request سياج المحاولة ومعرّفها وما بيتسجّل مع الأثر
 * @returns `applied`، أو `own_success` لو الأثر منشور قبل كده بنفس السياج ونفس الحمولة، أو
 *   `lost_lease` في أي حالة تانية
 */
export async function publishPdfArtifact(
  db: Database,
  ids: IdGenerator,
  request: PdfPublishRequest,
): Promise<PdfFenceAnswer> {
  const payload: PdfArtifactPayload = {
    artifactId: ids.newId(),
    cipherKeyVersion: request.publication.cipher.writeVersion,
    byteLength: pdfArtifactByteLength(request.publication.plainLength),
  };
  try {
    return await db.withTenant(request.fence.clinicId, async (tx) => {
      await lockRunningJob(tx, request.fence);
      await lockUploadedAttempt(tx, request);
      const expiresAt = await insertReadyArtifact(tx, request, payload);
      await markAttemptPublished(tx, request);
      await markJobReady(tx, request.fence, expiresAt);
      return { kind: "applied" };
    });
  } catch (error) {
    if (!(error instanceof PdfPublishMiss)) throw error;
    return rereadPublication(db, request, payload);
  }
}

/**
 * يقفل صف المهمة بالسياج المطلوب، وبعد القفل يتأكد من الساعة تاني.
 *
 * `WHERE` بيتفحص قبل ما القفل يتاخد، فلو المعاملة استنّت على قفل تاني ورجع الصف من غير تعديل،
 * PostgreSQL مش بيعيد فحص الشرط؛ المهمة وقتها ممكن تكون عدّت `lease_until` أو `deadline_at`.
 * عشان كده الفحص الحي بيتعاد بعد القفل، والكتابة الأخيرة بتعيده كمان.
 */
async function lockRunningJob(tx: Tx, fence: PdfUploadFence): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`SELECT id FROM invoice_pdf_jobs
    WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId}::uuid
      AND attempt=${fence.attempt} AND fence=${String(fence.fence)}
    FOR UPDATE`);
  if (rows.length !== 1) throw new PdfPublishMiss();
  const [live] = await tx.execute<{ live: boolean }>(sql`SELECT (status='running'
    AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()) AS live
    FROM invoice_pdf_jobs WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId}::uuid`);
  if (live?.live !== true) throw new PdfPublishMiss();
}

async function lockUploadedAttempt(tx: Tx, request: PdfPublishRequest): Promise<void> {
  const { fence, uploadId } = request;
  const rows = await tx.execute<{ id: string }>(sql`SELECT id FROM invoice_pdf_upload_attempts
    WHERE clinic_id=${fence.clinicId} AND id=${uploadId}::uuid AND job_id=${fence.jobId}::uuid
      AND attempt=${fence.attempt} AND fence=${String(fence.fence)} AND state='uploaded'
    FOR UPDATE`);
  if (rows.length !== 1) throw new PdfPublishMiss();
}

/**
 * `published_at` و`expires_at` اللي هنا بيستوفوا شرط `NOT NULL` بس؛ الحارس
 * `invoice_pdf_artifact_upload_guard` بيكتبهم من ساعة القاعدة، والرجوع هنا هو اللي بيتبني عليه
 * `ready_until` من غير ما القيمة تلف على JavaScript، فمفيش تقريب للميكروثانية.
 */
async function insertReadyArtifact(
  tx: Tx,
  request: PdfPublishRequest,
  payload: PdfArtifactPayload,
): Promise<string> {
  const { fence, uploadId } = request;
  const rows = await tx.execute<{ expires_at: string }>(sql`INSERT INTO invoice_pdf_artifacts
    (clinic_id,id,job_id,upload_id,state,cipher_key_version,byte_length,published_at,expires_at)
    VALUES (${fence.clinicId},${payload.artifactId}::uuid,${fence.jobId}::uuid,${uploadId}::uuid,'ready',
      ${payload.cipherKeyVersion},${payload.byteLength},clock_timestamp(),
      clock_timestamp()+interval '24 hours')
    RETURNING expires_at::text`);
  const row = rows[0];
  if (row === undefined) throw new PdfPublishMiss();
  return pdfReadyUntil(row.expires_at);
}

async function markAttemptPublished(tx: Tx, request: PdfPublishRequest): Promise<void> {
  const { fence, uploadId } = request;
  const rows = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_upload_attempts
    SET state='published'
    WHERE clinic_id=${fence.clinicId} AND id=${uploadId}::uuid AND job_id=${fence.jobId}::uuid
      AND attempt=${fence.attempt} AND fence=${String(fence.fence)} AND state='uploaded'
    RETURNING id`);
  if (rows.length !== 1) throw new PdfPublishMiss();
}

async function markJobReady(tx: Tx, fence: PdfUploadFence, expiresAt: string): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`UPDATE invoice_pdf_jobs
    SET status='ready',ready_until=${expiresAt}::timestamptz,clinic_slot=NULL,lease_token=NULL,
      lease_until=NULL,deadline_at=NULL,next_attempt_at=NULL,error_code=NULL,cleanup_due_at=NULL
    WHERE clinic_id=${fence.clinicId} AND id=${fence.jobId}::uuid AND status='running'
      AND attempt=${fence.attempt} AND fence=${String(fence.fence)}
      AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()
    RETURNING id`);
  if (rows.length !== 1) throw new PdfPublishMiss();
}

/**
 * إعادة القراءة بتجاوب `own_success` بس لو الحالة المسجّلة هي اللي النداء ده كان هيكتبها: المهمة
 * `ready` بنفس السياج ومفرّغة من أعمدة التأجير، و`ready_until` هي `expires_at` بتاع الأثر، والمحاولة
 * `published` بنفس السياج، والأثر `ready` لنفس المحاولة وبنفس الحمولة. أي حاجة تانية `lost_lease`.
 */
async function rereadPublication(
  db: Database,
  request: PdfPublishRequest,
  payload: PdfArtifactPayload,
): Promise<PdfFenceAnswer> {
  const { fence, uploadId } = request;
  return db.withTenant(fence.clinicId, async (tx) => {
    const rows = await tx.execute<{ own: boolean }>(sql`SELECT (
        j.status='ready' AND j.attempt=${fence.attempt} AND j.fence=${String(fence.fence)}
        AND j.clinic_slot IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL
        AND j.deadline_at IS NULL AND j.next_attempt_at IS NULL AND j.error_code IS NULL
        AND j.cleanup_due_at IS NULL AND j.ready_until=a.expires_at
        AND u.state='published' AND u.attempt=${fence.attempt} AND u.fence=${String(fence.fence)}
        AND a.state='ready'
        AND a.cipher_key_version=${payload.cipherKeyVersion} AND a.byte_length=${payload.byteLength}
      ) AS own
      FROM invoice_pdf_jobs j
      JOIN invoice_pdf_upload_attempts u
        ON u.clinic_id=j.clinic_id AND u.job_id=j.id AND u.id=${uploadId}::uuid
      JOIN invoice_pdf_artifacts a
        ON a.clinic_id=j.clinic_id AND a.job_id=j.id AND a.upload_id=u.id
      WHERE j.clinic_id=${fence.clinicId} AND j.id=${fence.jobId}::uuid`);
    return { kind: rows[0]?.own === true ? "own_success" : "lost_lease" };
  });
}

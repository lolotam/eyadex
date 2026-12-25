import { sql, type Database } from "@eyadex/db";

import type { PdfPublishRefusal } from "../domain/pdf-publish-check.ts";
import type { PdfPublishAnswer, PdfPublishJob } from "../ports/pdf-artifact-ledger.ts";
import type { PdfFenceAnswer } from "../ports/pdf-job-store.ts";

/**
 * ما إعادة القراءة بتحتاجه لتحديد النشر: هوية التأجير ومعرّف المحاولة، وما أكتر. المصادر
 * والحمولة مش جزء منها عمدًا: إعادة نداء مشروع لنشر اتكتب قبل كده لازم تتأكد حتى لو المصادر
 * اتغيّرت بعده.
 */
export interface PdfPublishIdentity {
  readonly job: PdfPublishJob;
  readonly uploadId: string;
}

/**
 * ما الأثر المنشور بيسجّله، محسوب من الـdomain قبل ما المعاملة تفتح. إعادة القراءة بتطابق بيه
 * الحمولة المحفوظة، فالقيم لازم تبقى هي نفسها اللي المعاملة كانت هتكتبها.
 */
export interface PdfArtifactPayload {
  readonly artifactId: string;
  readonly cipherKeyVersion: number;
  readonly byteLength: number;
}

/**
 * بعد الإخفاق: إعادة القراءة بتجاوب `own_success` بس لو الحالة المسجّلة هي اللي النداء ده كان
 * هيكتبها — المهمة `ready` بنفس الهوية الكاملة والسياج ومفرّغة من أعمدة التأجير، و`ready_until` هي
 * `expires_at` بتاع الأثر، والمحاولة `published` بنفس السياج، والأثر `ready` لنفس المحاولة وبنفس
 * الحمولة — وده تأكيد تاريخ حتى لو المصادر بقت قديمة أو العيادة مش مؤهلة. غير كده الرد بالسبب
 * اللي الإخفاق حمله، أو `lost_lease` لو ما حملش سبب.
 *
 * @param db قاعدة البيانات
 * @param identity هوية التأجير ومعرّف المحاولة
 * @param payload ما الأثر المنشور بيسجّله، بنفس القيم اللي المعاملة كانت هتكتبها
 * @param reason سبب الرفض اللي الإخفاق حمله، أو `undefined` لو ما حملش سبب
 * @returns `own_success` لو النشر ده ظاهر، وإلا الرد اللي الإخفاق بيطلبه
 */
export async function answerMiss(
  db: Database,
  identity: PdfPublishIdentity,
  payload: PdfArtifactPayload,
  reason: PdfPublishRefusal | undefined,
): Promise<PdfPublishAnswer> {
  const again = await rereadPublication(db, identity, payload);
  if (again.kind === "own_success") return again;
  return reason === undefined ? { kind: "lost_lease" } : { kind: "refused", reason };
}

/**
 * بعد خطأ اترفع بعد ما جسم المعاملة كمّل — قفل الجلسة، الـ `COMMIT` نفسه، أو إقرار ضايع: نفس
 * إعادة القراءة، لأن بس الخطأ ده هو اللي ممكن يخفي commit حصل فعلًا. النشر ظاهر يبقى
 * `own_success`؛ غير كده نفس الـobject بيرجع زي ما هو. الخطأ مش لازم يبقى `DatabaseError`: لما
 * الـ `COMMIT` ينزل وردّه يضيع، الـ driver بيرمي `Error` عادي (`CONNECTION_CLOSED`)، لأن
 * `asDatabaseError` بيبني `DatabaseError` من أعطال القاعدة اللي البلّغت عنها بس. خطأ اترفع قبل
 * ما الجسم يكمّل مش بيدخل هنا أصلًا — الـ wrapper لسه ما كتبش `COMMIT`، فمفيش حاجة تتقرا
 * وبيترمي على طول من النداء. استثناء عمره ما بيتحول لـ `lost_lease` أو رفض، ولو إعادة القراءة
 * نفسها رمت، الخطأ الأصلي هو اللي بيرجع: إعادة القراءة استكشاف مش نتيجة، وخطؤها عمره ما بيحل
 * محله.
 *
 * @param db قاعدة البيانات
 * @param identity هوية التأجير ومعرّف المحاولة
 * @param payload ما الأثر المنشور بيسجّله، بنفس القيم اللي المعاملة كانت هتكتبها
 * @param error الخطأ الأصلي اللي اترفع بعد ما جسم المعاملة كمّل
 * @returns `own_success` لو النشر ده ظاهر
 * @throws نفس الخطأ الأصلي لو النشر مش ظاهر أو إعادة القراءة نفسها فشلت
 */
export async function answerAfterError(
  db: Database,
  identity: PdfPublishIdentity,
  payload: PdfArtifactPayload,
  error: unknown,
): Promise<PdfPublishAnswer> {
  let again: PdfFenceAnswer;
  try {
    again = await rereadPublication(db, identity, payload);
  } catch {
    throw error;
  }
  if (again.kind === "own_success") return again;
  throw error;
}

/**
 * إعادة القراءة بتجاوب `own_success` للنشر ده بالظبط: الهوية الكاملة — الفاتورة وإصدارها وهوية
 * الرسم، وثابتة بعد القبول، فقيمة تانية معناها إن النداء ده مش بتاع النشر ده — مع السياج،
 * والمحاولة `published`، والأثر `ready` بنفس الحمولة و`ready_until` = `expires_at`. حقائق المصادر
 * الحالية مش هنا عمدًا: إعادة نداء مشروع لنشر اتكتب قبل كده لازم تتأكد حتى لو المصادر اتغيّرت بعده.
 */
async function rereadPublication(
  db: Database,
  identity: PdfPublishIdentity,
  payload: PdfArtifactPayload,
): Promise<PdfFenceAnswer> {
  const { job, uploadId } = identity;
  return db.withTenant(job.clinicId, async (tx) => {
    const rows = await tx.execute<{ own: boolean }>(sql`SELECT (
        j.status='ready' AND j.attempt=${job.attempt} AND j.fence=${String(job.fence)}
        AND j.invoice_id=${job.invoiceId}::uuid AND j.invoice_version=${job.invoiceVersion}
        AND j.render_revision=${job.renderRevision}
        AND j.clinic_slot IS NULL AND j.lease_token IS NULL AND j.lease_until IS NULL
        AND j.deadline_at IS NULL AND j.next_attempt_at IS NULL AND j.error_code IS NULL
        AND j.cleanup_due_at IS NULL AND j.ready_until=a.expires_at
        AND u.state='published' AND u.attempt=${job.attempt} AND u.fence=${String(job.fence)}
        AND a.state='ready'
        AND a.cipher_key_version=${payload.cipherKeyVersion} AND a.byte_length=${payload.byteLength}
      ) AS own
      FROM invoice_pdf_jobs j
      JOIN invoice_pdf_upload_attempts u
        ON u.clinic_id=j.clinic_id AND u.job_id=j.id AND u.id=${uploadId}::uuid
      JOIN invoice_pdf_artifacts a
        ON a.clinic_id=j.clinic_id AND a.job_id=j.id AND a.upload_id=u.id
      WHERE j.clinic_id=${job.clinicId} AND j.id=${job.jobId}::uuid`);
    return { kind: rows[0]?.own === true ? "own_success" : "lost_lease" };
  });
}

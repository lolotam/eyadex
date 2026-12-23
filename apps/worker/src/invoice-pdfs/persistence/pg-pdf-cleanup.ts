import { sql, type Database, type Tx } from "@eyadex/db";

import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import type {
  PdfCleanupDelays,
  PdfCleanupStore,
  PdfJobSettle,
  PdfUploadAdvance,
} from "../ports/pdf-cleanup-store.ts";
import { advancePdfUpload } from "./pg-pdf-cleanup-advance.ts";
import {
  lockPdfArtifactOfUpload,
  lockPdfJob,
  lockPdfUpload,
  readPdfUploadJobId,
} from "./pg-pdf-cleanup-locks.ts";
import { settlePdfJob } from "./pg-pdf-cleanup-settle.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";

/**
 * مخزن تنظيف أدلة PDF على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * كل طريقة بتخرج عبر `withPdfDbFailure`، فأي خطأ من القاعدة بيوصل مصنّفًا `pdf_db_unavailable`.
 */
export class PgPdfCleanupStore implements PdfCleanupStore {
  /**
   * @param db قاعدة البيانات
   */
  constructor(private readonly db: Database) {}

  dueJobs(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readDueJobs(this.db, clinicId, limit));
  }

  jobUploads(clinicId: string, jobId: string): Promise<readonly string[]> {
    return withPdfDbFailure(() => readJobUploads(this.db, clinicId, jobId));
  }

  advanceUpload(
    clinicId: string,
    uploadId: string,
    delays: PdfCleanupDelays,
  ): Promise<PdfUploadAdvance> {
    return withPdfDbFailure(() => advancePdfUpload(this.db, clinicId, uploadId, delays));
  }

  finishDeletion(clinicId: string, uploadId: string): Promise<"applied" | "gone"> {
    return withPdfDbFailure(() => finishPdfDeletion(this.db, clinicId, uploadId));
  }

  rescheduleDeletion(
    clinicId: string,
    uploadId: string,
    reconcileMs: number,
  ): Promise<"applied" | "gone"> {
    return withPdfDbFailure(() => reschedulePdfDeletion(this.db, clinicId, uploadId, reconcileMs));
  }

  settleJob(clinicId: string, jobId: string): Promise<PdfJobSettle> {
    return withPdfDbFailure(() => settlePdfJob(this.db, clinicId, jobId));
  }
}

/**
 * يقرأ صفحة المهام النهائية المستحقة من `invoice_pdf_cleanup`: الحالات الأربع النهائية
 * (نفس اللي `isPdfTerminalJobStatus` وCHECK الجدول بيقولوها) وموعد التنظيف ما عداش، الأقدم
 * ثم بالمعرّف. شرط الحالة مقصود: مهمة مش نهائية ما بتظهرش حتى لو عندها موعد قديم.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param limit حجم الصفحة
 * @returns معرّفات المهام
 */
async function readDueJobs(
  db: Database,
  clinicId: string,
  limit: number,
): Promise<readonly string[]> {
  return db.withTenant(clinicId, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`SELECT id::text FROM invoice_pdf_jobs
      WHERE clinic_id=${clinicId} AND status IN ('failed','cancelled','superseded','expired')
        AND cleanup_due_at<=clock_timestamp()
      ORDER BY cleanup_due_at,id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  });
}

/**
 * يقرأ معرّفات محاولات المهمة بترتيب المحاولة (فهرس `(clinic_id, job_id, attempt)`)، من
 * غير أي عمود تاني: لا مفتاح ولا وقت.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @returns معرّفات المحاولات، أو قائمة فاضية
 */
async function readJobUploads(
  db: Database,
  clinicId: string,
  jobId: string,
): Promise<readonly string[]> {
  return db.withTenant(clinicId, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`SELECT id::text
      FROM invoice_pdf_upload_attempts WHERE clinic_id=${clinicId} AND job_id=${jobId}::uuid
      ORDER BY attempt`);
    return rows.map((row) => row.id);
  });
}

/** حقائق المحاولة بعد أقفال خطوتها؛ مفيش وقت بيُقارن هنا، فالحالات كافية. */
interface DeletingRow {
  readonly job_id: string;
  readonly state: PdfUploadState;
  readonly artifact_id: string | null;
  readonly artifact: PdfArtifactState | null;
}

/**
 * يقفل سلسلة محاولة رفع واحدة بنفس ترتيب كل معاملة تانية (مهمة، محاولة، أثر) ويقرا
 * حالتها بعد الأقفال. الصف الناقص تحت النطاق، أو اللي مش `deleting`، بيرجع `undefined`:
 * `finishDeletion` و`rescheduleDeletion` بيجاوبوا عليه `gone` من غير كتابة، فصف اتقرر
 * واتسيب بيفضل `updated_at` بتاعه زي ما هو.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @returns حقائق الصف، أو `undefined`
 */
async function lockDeletingUpload(
  tx: Tx,
  clinicId: string,
  uploadId: string,
): Promise<DeletingRow | undefined> {
  const jobId = await readPdfUploadJobId(tx, clinicId, uploadId);
  if (jobId === undefined) return undefined;
  if (!(await lockPdfJob(tx, clinicId, jobId))) return undefined;
  if (!(await lockPdfUpload(tx, clinicId, jobId, uploadId))) return undefined;
  await lockPdfArtifactOfUpload(tx, clinicId, jobId, uploadId);
  const [row] = await tx.execute<DeletingRow>(sql`SELECT u.job_id::text AS job_id, u.state,
      a.id::text AS artifact_id, a.state AS artifact
    FROM invoice_pdf_upload_attempts u
    LEFT JOIN invoice_pdf_artifacts a ON a.clinic_id=u.clinic_id AND a.upload_id=u.id
    WHERE u.clinic_id=${clinicId} AND u.id=${uploadId}::uuid AND u.job_id=${jobId}::uuid`);
  return row?.state === "deleting" ? row : undefined;
}

/**
 * ينهي حذفًا بدأ: الأثر اللي بيرجع للمحاولة و`deleting` بيتحول `deleted` الأول، ثم المحاولة
 * نفسها — في معاملة واحدة، فالاتنين بيوصلوا `deleted` مع بعض وده اللي بيخلّي المسح
 * المقيّد يسترجعهم مع بعض. القاعدة بتختم `deleted_at` للاتنين. أي شكل تاني `gone`.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @returns `applied` أو `gone`
 * @throws TypeError لو كتابة تحت قفل رجعت صفر صفوف: خلل ثابت مش فشل قاعدة
 */
async function finishPdfDeletion(
  db: Database,
  clinicId: string,
  uploadId: string,
): Promise<"applied" | "gone"> {
  return db.withTenant(clinicId, async (tx) => {
    const row = await lockDeletingUpload(tx, clinicId, uploadId);
    if (row === undefined) return "gone";
    // A write that would match no row is not issued: the artifact moves only from `deleting`.
    if (row.artifact === "deleting") {
      const artifacts = await tx.execute(sql`UPDATE invoice_pdf_artifacts SET state='deleted'
        WHERE clinic_id=${clinicId} AND id=${row.artifact_id}::uuid AND upload_id=${uploadId}::uuid
          AND state='deleting'
        RETURNING id`);
      if (artifacts.length !== 1) throw new TypeError("pdf_cleanup_finish_artifact_missed");
    }
    const uploads = await tx.execute(sql`UPDATE invoice_pdf_upload_attempts SET state='deleted'
      WHERE clinic_id=${clinicId} AND id=${uploadId}::uuid AND job_id=${row.job_id}::uuid
        AND state='deleting' AND writer_stopped_at IS NOT NULL
      RETURNING id`);
    if (uploads.length !== 1) throw new TypeError("pdf_cleanup_finish_upload_missed");
    return "applied";
  });
}

/**
 * يعيد جدولة حذف: نفس الأقفال، والمحاولة اللي لسه `deleting` بتاخد موعد تسوية على ساعة
 * القاعدة زائد الزمن المربوط كفاصل. أي شكل تاني `gone` ومن غير كتابة.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @param reconcileMs زمن التسوية بالمللي ثانية
 * @returns `applied` أو `gone`
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function reschedulePdfDeletion(
  db: Database,
  clinicId: string,
  uploadId: string,
  reconcileMs: number,
): Promise<"applied" | "gone"> {
  return db.withTenant(clinicId, async (tx) => {
    const row = await lockDeletingUpload(tx, clinicId, uploadId);
    if (row === undefined) return "gone";
    const rows = await tx.execute(sql`UPDATE invoice_pdf_upload_attempts
      SET cleanup_due_at=clock_timestamp()+(${reconcileMs}*interval '1 millisecond')
      WHERE clinic_id=${clinicId} AND id=${uploadId}::uuid AND job_id=${row.job_id}::uuid
        AND state='deleting'
      RETURNING id`);
    if (rows.length !== 1) throw new TypeError("pdf_cleanup_reschedule_missed");
    return "applied";
  });
}

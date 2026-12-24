import { sql, type Database, type Tx } from "@eyadex/db";

import {
  isPdfTerminalJobStatus,
  pdfUploadCleanupDecision,
} from "../domain/pdf-cleanup-decision.ts";
import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfCleanupDelays, PdfUploadAdvance } from "../ports/pdf-cleanup-store.ts";
import {
  lockPdfArtifactOfUpload,
  lockPdfJob,
  lockPdfUpload,
  readPdfUploadJobId,
} from "./pg-pdf-cleanup-locks.ts";
import { pdfLiveAttemptSql } from "./pg-pdf-live-attempt.ts";

/**
 * حقائق صف المحاولة كما تُقرأ بعد الأقفال. المحاولة الحية (`live_attempt`) بتتحسب في SQL
 * مش في التطبيق، والوقتان (`due` و`deadline_passed`) بيتقارنوا بساعة القاعدة في نفس الجملة،
 * فكل حاجة هنا اتشافت بعد آخر انتظار قفل. `artifact_id` و`artifact` بيرجعوا `null` مع بعض
 * لو مفيش أثر للمحاولة: الاتنين من نفس الصف المربوط.
 */
interface UploadFactRow {
  readonly job_id: string;
  readonly storage_key: string;
  readonly state: PdfUploadState;
  readonly stamped: boolean;
  readonly job_status: string;
  readonly live_attempt: boolean;
  readonly artifact_id: string | null;
  readonly artifact: PdfArtifactState | null;
  readonly due: boolean;
  readonly deadline_passed: boolean;
}

/**
 * الخطوة المقفولة لمحاولة رفع واحدة (ADR-0042): أي حاجة بتلاقي صف — موعد مهمة مستحق أو
 * مسح مستقل — بتمر من هنا. المعاملة: قراءة `job_id` (من غير قفل)، ثم قفل المهمة، ثم قفل
 * المحاولة، ثم قفل الأثر اللي بيرجع لها، ثم قراءة الحقائق تاني بساعة القاعدة، ثم القرار
 * الصافي، ثم انتقال واحد على الأكثر. صف مش موجود تحت النطاق بيجاوب `missing` قبل أي قفل
 * أو كتابة. صف حقائقه اتغيّرت وهو بيستنّى القفل بيتقرر على اللي بيقراه بعد الانتظار، فمسحين
 * ما بيبدأوش حذف نفس الصف أبدًا؛ وحذف بدأ ممكن الاتنين يكمّلوه.
 *
 * الكتابات: `delete` بينقل المحاولة `deleting` بموعد التسوية وبياخد معاه أثره الـ `expired`؛
 * `retire_and_delete` بينقل الأثر `ready → expired → deleting` ثم المحاولة `deleting`؛
 * `unproven` بيكتب موعد إعادة الفحص بس. `resume` وكل `leave` ما بيكتبوش. الأثر بيتكتب قبل
 * المحاولة دايمًا: `invoice_pdf_upload_cleanup_guard` لازم يلاقي الأثر سيب `ready`.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @param delays زمنا إعادة الفحص والتسوية
 * @returns إجابة الخطوة؛ `deleting` بتحمل هوية المهمة ومفتاح الصف نفسه
 * @throws TypeError لو كتابة تحت قفل رجعت صفر صفوف: خلل ثابت مش فشل قاعدة
 */
export async function advancePdfUpload(
  db: Database,
  clinicId: string,
  uploadId: string,
  delays: PdfCleanupDelays,
): Promise<PdfUploadAdvance> {
  return db.withTenant(clinicId, async (tx) => {
    const jobId = await readPdfUploadJobId(tx, clinicId, uploadId);
    if (jobId === undefined) return { kind: "left", reason: "missing" };
    if (!(await lockPdfJob(tx, clinicId, jobId))) return { kind: "left", reason: "missing" };
    if (!(await lockPdfUpload(tx, clinicId, jobId, uploadId))) {
      return { kind: "left", reason: "missing" };
    }
    await lockPdfArtifactOfUpload(tx, clinicId, jobId, uploadId);
    const [row] = await tx.execute<UploadFactRow>(sql`SELECT u.job_id::text AS job_id,
        u.storage_key, u.state, (u.writer_stopped_at IS NOT NULL) AS stamped, j.status AS job_status,
        ${pdfLiveAttemptSql} AS live_attempt,
        a.id::text AS artifact_id, a.state AS artifact,
        (u.cleanup_due_at IS NULL OR u.cleanup_due_at<=clock_timestamp()) AS due,
        (u.upload_deadline_at<=clock_timestamp()) AS deadline_passed
      FROM invoice_pdf_upload_attempts u
      JOIN invoice_pdf_jobs j ON j.clinic_id=u.clinic_id AND j.id=u.job_id
      LEFT JOIN invoice_pdf_artifacts a ON a.clinic_id=u.clinic_id AND a.upload_id=u.id
      WHERE u.clinic_id=${clinicId} AND u.id=${uploadId}::uuid AND u.job_id=${jobId}::uuid`);
    if (row === undefined) return { kind: "left", reason: "missing" };
    const decision = pdfUploadCleanupDecision({
      state: row.state,
      writerStopped: row.stamped,
      liveAttempt: row.live_attempt,
      jobTerminal: isPdfTerminalJobStatus(row.job_status),
      artifact: row.artifact,
      due: row.due,
      deadlinePassed: row.deadline_passed,
    });
    switch (decision.kind) {
      case "leave":
        return { kind: "left", reason: decision.reason };
      case "resume":
        return { ...deletingAnswer(row), began: false };
      case "unproven":
        await scheduleRecheck(tx, clinicId, uploadId, row, delays.recheckMs);
        return { kind: "unproven" };
      case "delete":
        // The artifact id and state come from one joined row, so they are null together or set together.
        if (row.artifact === "expired") {
          await moveArtifact(tx, clinicId, row.artifact_id!, "expired", "deleting");
        }
        await beginDeletion(tx, clinicId, uploadId, row, delays.reconcileMs);
        return { ...deletingAnswer(row), began: true };
      case "retire_and_delete":
        await moveArtifact(tx, clinicId, row.artifact_id!, "ready", "expired");
        await moveArtifact(tx, clinicId, row.artifact_id!, "expired", "deleting");
        await beginDeletion(tx, clinicId, uploadId, row, delays.reconcileMs);
        return { ...deletingAnswer(row), began: true };
    }
  });
}

function deletingAnswer(row: UploadFactRow): {
  kind: "deleting";
  jobId: string;
  storageKey: string;
} {
  return { kind: "deleting", jobId: row.job_id, storageKey: row.storage_key };
}

/**
 * بينقل الأثر من حالة لحالة بشرط الحالة اللي القرار اعتمد عليها؛ مش بيكتب `deleted_at`
 * ولا أي وقت بنفسه: زناد `invoice_pdf_evidence_clock` بيشيل قيمته زي ما هي.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param artifactId معرّف الأثر
 * @param from الحالة اللي القرار شافها
 * @param to الحالة الجديدة
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function moveArtifact(
  tx: Tx,
  clinicId: string,
  artifactId: string,
  from: PdfArtifactState,
  to: PdfArtifactState,
): Promise<void> {
  const rows = await tx.execute(sql`UPDATE invoice_pdf_artifacts SET state=${to}
    WHERE clinic_id=${clinicId} AND id=${artifactId}::uuid AND state=${from}
    RETURNING id`);
  if (rows.length !== 1) throw new TypeError("pdf_cleanup_artifact_missed");
}

/**
 * بينقل المحاولة `deleting` بموعد تسوية على ساعة القاعدة زائد الزمن المربوط كفاصل. الشرط
 * بيشيل الحالة والختم اللي القرار اعتمد عليهم، وما يعدّيش صف وراه أثر `ready` (نفس شرط
 * `invoice_pdf_upload_cleanup_guard`، هنا قبل ما الجملة تتبعت). القاعدة بتختم `terminal_at`
 * أول مرة، و`updated_at`.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @param row الحقائق كما قُرئت بعد الأقفال
 * @param reconcileMs زمن التسوية بالمللي ثانية
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function beginDeletion(
  tx: Tx,
  clinicId: string,
  uploadId: string,
  row: UploadFactRow,
  reconcileMs: number,
): Promise<void> {
  const rows = await tx.execute(sql`UPDATE invoice_pdf_upload_attempts
    SET state='deleting',cleanup_due_at=clock_timestamp()+(${reconcileMs}*interval '1 millisecond')
    WHERE clinic_id=${clinicId} AND id=${uploadId}::uuid AND job_id=${row.job_id}::uuid
      AND state=${row.state} AND writer_stopped_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM invoice_pdf_artifacts a WHERE a.clinic_id=${clinicId}
        AND a.upload_id=${uploadId}::uuid AND a.state='ready')
    RETURNING id`);
  if (rows.length !== 1) throw new TypeError("pdf_cleanup_upload_missed");
}

/**
 * بيعِد جدولة صف غير مثبت: `cleanup_due_at` على ساعة القاعدة زائد زمن إعادة الفحص، ومن
 * غير أي تغيير تاني. الشرط بيشيل الحالة وغياب الختم اللي القرار اعتمد عليهم: الصف ده
 * مش بيتحذف أبدًا من هنا، بس بيتنعَد له موعد محدود.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @param row الحقائق كما قُرئت بعد الأقفال
 * @param recheckMs زمن إعادة الفحص بالمللي ثانية
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function scheduleRecheck(
  tx: Tx,
  clinicId: string,
  uploadId: string,
  row: UploadFactRow,
  recheckMs: number,
): Promise<void> {
  const rows = await tx.execute(sql`UPDATE invoice_pdf_upload_attempts
    SET cleanup_due_at=clock_timestamp()+(${recheckMs}*interval '1 millisecond')
    WHERE clinic_id=${clinicId} AND id=${uploadId}::uuid AND job_id=${row.job_id}::uuid
      AND state=${row.state} AND writer_stopped_at IS NULL
    RETURNING id`);
  if (rows.length !== 1) throw new TypeError("pdf_cleanup_recheck_missed");
}

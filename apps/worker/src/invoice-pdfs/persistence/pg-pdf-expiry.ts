import { sql, type Database, type Tx } from "@eyadex/db";

import { pdfExpiryDecision, type PdfExpiryDecision } from "../domain/pdf-cleanup-decision.ts";
import type { PdfArtifactState, PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfExpiryCandidate, PdfExpiryStore } from "../ports/pdf-expiry-store.ts";
import { lockPdfArtifact, lockPdfJob, lockPdfUploadOfArtifact } from "./pg-pdf-cleanup-locks.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";

/** صف مرشّح الانتهاء كما بيرجع من صفحة القراءة. */
interface ExpiryCandidateRow {
  readonly job_id: string;
  readonly upload_id: string;
  readonly artifact_id: string;
}

/** حقائق الأثر والمهمة والمحاولة كما تُقرأ بعد الأقفال؛ الأوقات نص القاعدة بميكروثانيته. */
interface ExpiryFactRow {
  readonly status: string;
  readonly ready_until: string | null;
  readonly upload_id: string;
  readonly upload_state: PdfUploadState;
  readonly artifact_state: PdfArtifactState;
  readonly expires_at: string;
  readonly due: boolean;
}

/**
 * ينتهي آثار PDF المستحقة على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * كل طريقة بتخرج عبر `withPdfDbFailure`، فأي خطأ من القاعدة بيوصل مصنّفًا `pdf_db_unavailable`.
 */
export class PgPdfExpiryStore implements PdfExpiryStore {
  /**
   * @param db قاعدة البيانات
   */
  constructor(private readonly db: Database) {}

  dueArtifacts(clinicId: string, limit: number): Promise<readonly PdfExpiryCandidate[]> {
    return withPdfDbFailure(() => readDueArtifacts(this.db, clinicId, limit));
  }

  expire(clinicId: string, candidate: PdfExpiryCandidate): Promise<PdfExpiryDecision> {
    return withPdfDbFailure(() => expirePdfArtifact(this.db, clinicId, candidate));
  }
}

/**
 * يقرأ صفحة الآثار المستحقة من `invoice_pdf_artifact_expiry`: `ready`، عدى انتهاؤها، ومهمتها
 * `ready`. المهمة بتتقرا لأن القبول بيتفوّق على مهمة `ready` اللي أثرها عدى، فالمهمة
 * النهائية المالكة أثر `ready` بتقعد من مرحلة المهام مش من هنا.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param limit حجم الصفحة
 * @returns المرشّحين، الأقدم انتهاءً ثم بالمعرّف
 */
async function readDueArtifacts(
  db: Database,
  clinicId: string,
  limit: number,
): Promise<readonly PdfExpiryCandidate[]> {
  return db.withTenant(clinicId, async (tx) => {
    const rows = await tx.execute<ExpiryCandidateRow>(sql`SELECT a.job_id::text AS job_id,
        a.upload_id::text AS upload_id, a.id::text AS artifact_id
      FROM invoice_pdf_artifacts a
      JOIN invoice_pdf_jobs j ON j.clinic_id=a.clinic_id AND j.id=a.job_id
      WHERE a.clinic_id=${clinicId} AND a.state='ready' AND a.expires_at<=clock_timestamp()
        AND j.status='ready'
      ORDER BY a.expires_at,a.id LIMIT ${limit}`);
    return rows.map((row) => ({
      jobId: row.job_id,
      uploadId: row.upload_id,
      artifactId: row.artifact_id,
    }));
  });
}

/**
 * ينتهي أثرًا واحدًا في معاملة واحدة. الأقفال بالترتيب: المهمة، ثم محاولة الرفع اللي
 * الأثر بيسمّيها، ثم الأثر. الحقائق بتتقرا تاني بعد الأقفال، والوقت (`due`) بيتقارن
 * بساعة القاعدة في نفس جملة القراءة، فما فيش قيمة اتقرت قبل انتظار قفل. `upload_id` بتاع
 * الأثر هو اللي بيقرر: مرشّح بيسمّي محاولة تانية بيجاوب `gone` من غير ما يقرر على صفها.
 *
 * `expire` بيكتب المهمة `expired` بموعد تنظيف على ساعة القاعدة و`ready_until` فاضي، ثم
 * الأثر `expired`؛ كل كتابة شرطها (الحالة والمرآة) في `WHERE`، وترجع صف واحد أو المعاملة
 * كلها بترجع. `gone` والشذوذ ما بيكتبوش.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param candidate المرشّح
 * @returns قرار الانتهاء
 * @throws TypeError لو كتابة تحت قفل رجعت صفر صفوف: خلل ثابت مش فشل قاعدة
 */
async function expirePdfArtifact(
  db: Database,
  clinicId: string,
  candidate: PdfExpiryCandidate,
): Promise<PdfExpiryDecision> {
  const { jobId, uploadId, artifactId } = candidate;
  return db.withTenant(clinicId, async (tx) => {
    if (!(await lockPdfJob(tx, clinicId, jobId))) return { kind: "gone" };
    await lockPdfUploadOfArtifact(tx, clinicId, jobId, artifactId);
    if (!(await lockPdfArtifact(tx, clinicId, jobId, artifactId))) return { kind: "gone" };
    const [row] =
      await tx.execute<ExpiryFactRow>(sql`SELECT j.status, j.ready_until::text AS ready_until,
        a.upload_id::text AS upload_id, a.state AS artifact_state, a.expires_at::text AS expires_at,
        u.state AS upload_state, (a.expires_at<=clock_timestamp()) AS due
      FROM invoice_pdf_jobs j
      JOIN invoice_pdf_artifacts a ON a.clinic_id=j.clinic_id AND a.job_id=j.id
      JOIN invoice_pdf_upload_attempts u ON u.clinic_id=a.clinic_id AND u.job_id=a.job_id
        AND u.id=a.upload_id
      WHERE j.clinic_id=${clinicId} AND j.id=${jobId}::uuid AND a.id=${artifactId}::uuid`);
    // The foreign key guarantees the artifact's own upload, so an inner join loses no shape.
    if (row === undefined || row.upload_id !== uploadId) return { kind: "gone" };
    const decision = pdfExpiryDecision({
      jobStatus: row.status,
      mirrorMatches: row.ready_until === row.expires_at,
      uploadState: row.upload_state,
      artifactState: row.artifact_state,
      due: row.due,
    });
    if (decision.kind !== "expire") return decision;
    await expireJobRow(tx, clinicId, jobId, row.expires_at);
    await expireArtifactRow(tx, clinicId, candidate);
    return decision;
  });
}

/**
 * يكتب انتهاء المهمة: `ready → expired`، `ready_until` فاضي (قيد الجدول يربطهما)، وموعد
 * التنظيف على ساعة القاعدة في لحظة الكتابة، فالمهمة بتبقى نهائية بموعد مستحق وزيارة المسح
 * نفسها بتزورها. الشرط بيشيل حالة المهمة والمرآة اللي القرار اعتمد عليهم؛ المرآة بتعدي
 * كنص القاعدة `::text::timestamptz` عشان الميكروثانية ما تضيعش.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param expiresAt نص `expires_at` كما اتقرأ
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function expireJobRow(
  tx: Tx,
  clinicId: string,
  jobId: string,
  expiresAt: string,
): Promise<void> {
  const rows = await tx.execute(sql`UPDATE invoice_pdf_jobs
    SET status='expired',ready_until=NULL,cleanup_due_at=clock_timestamp()
    WHERE clinic_id=${clinicId} AND id=${jobId}::uuid AND status='ready'
      AND ready_until=${expiresAt}::text::timestamptz
    RETURNING id`);
  if (rows.length !== 1) throw new TypeError("pdf_expiry_job_missed");
}

/**
 * يكتب انتهاء الأثر `ready → expired`، بشرط الحالة والمحاولة اللي القرار اعتمد عليهم.
 * بكده مفتاح التوليد الفريد (`invoice_pdf_current_generation`) بيفضّي حتى من غير طلب تاني.
 *
 * @param tx معاملة العيادة
 * @param clinicId معرّف العيادة
 * @param candidate المرشّح
 * @throws TypeError لو الكتابة رجعت صفر صفوف
 */
async function expireArtifactRow(
  tx: Tx,
  clinicId: string,
  candidate: PdfExpiryCandidate,
): Promise<void> {
  const rows = await tx.execute(sql`UPDATE invoice_pdf_artifacts SET state='expired'
    WHERE clinic_id=${clinicId} AND job_id=${candidate.jobId}::uuid AND id=${candidate.artifactId}::uuid
      AND state='ready' AND upload_id=${candidate.uploadId}::uuid
    RETURNING id`);
  if (rows.length !== 1) throw new TypeError("pdf_expiry_artifact_missed");
}

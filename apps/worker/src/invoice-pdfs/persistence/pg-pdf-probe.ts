import { sql, type Database } from "@eyadex/db";

import type {
  PdfEvidenceOverview,
  PdfEvidenceProbe,
  PdfEvidenceProbeStore,
} from "../ports/pdf-evidence-probes.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";
import { pdfLiveAttemptSql } from "./pg-pdf-live-attempt.ts";

/**
 * الصفوف اللي إجابة `unproven` بتحتفظ بيها، على أي مهمة، مستحقة أو لا: محاولة `allocated` من
 * غير الختم عدت مهلة رفعها، ومحاولة `unknown` من غير الختم، ولا واحدة فيهم محاولة حية. نفس
 * الشروط اللي `expiredAllocations` و`dueUnknowns` بيستثنوا منها الاستحقاق والمهمة النهائية.
 */
const UNPROVEN = sql`(u.state='allocated' AND u.writer_stopped_at IS NULL
    AND u.upload_deadline_at<=clock_timestamp() AND NOT ${pdfLiveAttemptSql})
  OR (u.state='unknown' AND u.writer_stopped_at IS NULL AND NOT ${pdfLiveAttemptSql})`;

/**
 * الأشكال اللي `pdfUploadCleanupDecision` بتسيبها `inconsistent` على أي مهمة، مكتوبة حالة بحالة
 * زي القاعدة بالظبط، بلا زيادة ولا نقصان. `a` هو أثر المحاولة من ربط `LEFT JOIN` على
 * `UNIQUE (clinic_id, upload_id)`، ف`a.id IS NULL` معناها مفيش أثر:
 *
 * - `allocated` مختمة: القاعدة بتسأل عن الختم قبل أي حاجة.
 * - `unknown` مختمة ورا أثر `ready`: الزناد بيرفض تحذفها.
 * - `uploaded` مش حية، من غير الختم أو وراها أثر من أي حالة: الحية `live`، والمختمة من غير
 *   أثر `delete`.
 * - `published` من غير الختم، أو من غير أثر، أو وراها أثر `deleting` أو `deleted`: أثر `ready`
 *   و`expired` إجابات تانية، فمش من هنا.
 *
 * `deleting` و`deleted` عمرهم ما بيرجعوا `inconsistent`، فمش في الشرط.
 */
const INCONSISTENT = sql`(u.state='allocated' AND u.writer_stopped_at IS NOT NULL)
  OR (u.state='unknown' AND u.writer_stopped_at IS NOT NULL AND a.state='ready')
  OR (u.state='uploaded' AND NOT ${pdfLiveAttemptSql}
    AND (u.writer_stopped_at IS NULL OR a.id IS NOT NULL))
  OR (u.state='published'
    AND (u.writer_stopped_at IS NULL OR a.id IS NULL OR a.state IN ('deleting','deleted')))`;

/** صف النظرة كما بيرجع من القاعدة: العدد `int4`، والسن `timestamptz` كنص بميكروثانيته أو `null`. */
interface OverviewRow {
  readonly unproven: number;
  readonly oldest: string | null;
}

/** صف المسبار كما بيرجع من القاعدة: عددين `int4`. */
interface ProbeRow {
  readonly ready_job_without_artifact: number;
  readonly inconsistent_uploads: number;
}

/**
 * مسبارات أدلة PDF على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * كل طريقة جملة `SELECT` واحدة جوه `withTenant` كـ `eyadex_app`، من غير أي قفل، وبتخرج عبر
 * `withPdfDbFailure` فأي خطأ من القاعدة بيوصل مصنّفًا `pdf_db_unavailable`. مفيش حاجة بتتكتب
 * من هنا.
 */
export class PgPdfProbeStore implements PdfEvidenceProbeStore {
  /**
   * @param db قاعدة البيانات
   */
  constructor(private readonly db: Database) {}

  overview(clinicId: string): Promise<PdfEvidenceOverview> {
    return withPdfDbFailure(() => readOverview(this.db, clinicId));
  }

  probe(clinicId: string): Promise<PdfEvidenceProbe> {
    return withPdfDbFailure(() => readProbe(this.db, clinicId));
  }
}

/**
 * يعدّ صفوف `UNPROVEN` وبيقرا أقدم `created_at` بينهم كنص القاعدة، متحوّل لـ `Date` على
 * الحدود زي كل وقت بيتقرا في العقد ده. التجمع من غير `GROUP BY` بيرجع صف واحد دايمًا:
 * صفر و`null` لو مفيش صف.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @returns العدد وأقدم سن، أو `null` للسن لو مفيش صف
 */
async function readOverview(db: Database, clinicId: string): Promise<PdfEvidenceOverview> {
  return db.withTenant(clinicId, async (tx) => {
    const [row] = await tx.execute<OverviewRow>(sql`SELECT count(*)::int AS unproven,
        min(u.created_at)::text AS oldest
      FROM invoice_pdf_upload_attempts u
      JOIN invoice_pdf_jobs j ON j.clinic_id=u.clinic_id AND j.id=u.job_id
      WHERE u.clinic_id=${clinicId} AND (${UNPROVEN})`);
    const oldest = row?.oldest ?? null;
    return {
      unproven: row?.unproven ?? 0,
      oldestUnprovenAt: oldest === null ? null : new Date(oldest),
    };
  });
}

/**
 * بيقيس شذوذ العيادة في جملة واحدة: مهام `ready` اللي ما وراهاش أثر `ready`
 * (`invoice_pdf_one_ready` بيخدم الفحص)، وصفوف `INCONSISTENT` بربط الأثر. كل عدد اتجمع في
 * جملة القاعدة نفسها، فالاتنين من لقطة واحدة.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @returns العددان
 */
async function readProbe(db: Database, clinicId: string): Promise<PdfEvidenceProbe> {
  return db.withTenant(clinicId, async (tx) => {
    const [row] = await tx.execute<ProbeRow>(sql`SELECT
        (SELECT count(*)::int FROM invoice_pdf_jobs j WHERE j.clinic_id=${clinicId} AND j.status='ready'
          AND NOT EXISTS (SELECT 1 FROM invoice_pdf_artifacts a
            WHERE a.clinic_id=j.clinic_id AND a.job_id=j.id AND a.state='ready')) AS ready_job_without_artifact,
        (SELECT count(*)::int FROM invoice_pdf_upload_attempts u
          JOIN invoice_pdf_jobs j ON j.clinic_id=u.clinic_id AND j.id=u.job_id
          LEFT JOIN invoice_pdf_artifacts a ON a.clinic_id=u.clinic_id AND a.upload_id=u.id
          WHERE u.clinic_id=${clinicId} AND (${INCONSISTENT})) AS inconsistent_uploads`);
    return {
      readyJobWithoutArtifact: row?.ready_job_without_artifact ?? 0,
      inconsistentUploads: row?.inconsistent_uploads ?? 0,
    };
  });
}

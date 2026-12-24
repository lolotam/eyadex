import { sql, type Database } from "@eyadex/db";

import type { PdfScanStore } from "../ports/pdf-scan-store.ts";
import { withPdfDbFailure } from "./pg-pdf-db-failure.ts";
import { pdfLiveAttemptSql } from "./pg-pdf-live-attempt.ts";

/** جزء SQL مربوط بلا parameters، بيتتركّب في جملة أكبر؛ `@eyadex/db` بيصدّر الوسم `sql` بس. */
type SqlFragment = ReturnType<typeof sql>;

/**
 * مهمة مش نهائية في SQL: حالتها مش واحدة من `failed` و`cancelled` و`superseded` و`expired`.
 * بيتحسب في الجملة نفسها، مش من حالة الـ application قريتها قبل كده. المهمة النهائية مالهاش
 * محاولة حية، وصفوفها بتوصل من موعدها عبر المسح، فقوائم المحاولات الست بتفضّل صفوفها.
 */
const NOT_TERMINAL_JOB = sql`j.status NOT IN ('failed','cancelled','superseded','expired')`;

/** المهمة النهائية في SQL: نفس الحالات الأربع اللي CHECK الجدول و`isPdfTerminalJobStatus` بيقولوها. */
const TERMINAL_JOB = sql`j.status IN ('failed','cancelled','superseded','expired')`;

/**
 * الصف مستحق: `cleanup_due_at` فاضي أو ما عداش بساعة القاعدة في نفس الجملة. نفس التعبير اللي
 * الخطوة المقفولة بتقراه كحقيقة `due` بعد الأقفال (`pg-pdf-cleanup-advance.ts`).
 */
const DUE = sql`(u.cleanup_due_at IS NULL OR u.cleanup_due_at<=clock_timestamp())`;

/** مهلة رفع المحاولة عدت بساعة القاعدة؛ بيتسأل عنها في حالة `allocated` بس. */
const DEADLINE_PASSED = sql`u.upload_deadline_at<=clock_timestamp()`;

/**
 * المهمة مالكة دليل: ليها محاولة واحدة على الأقل مش `deleted`. بتتقرا من غير قفل، وبتخدمها
 * `UNIQUE (clinic_id, job_id, id)` على المحاولة.
 */
const OWNS_EVIDENCE = sql`EXISTS (SELECT 1 FROM invoice_pdf_upload_attempts u
  WHERE u.clinic_id=j.clinic_id AND u.job_id=j.id AND u.state<>'deleted')`;

/** `deleting` ومستحقة: القاعدة بتجاوب `resume`. */
const DELETING_DUE = sql`u.state='deleting' AND ${DUE}`;

/**
 * `unknown` مختمة وراها مفيش أثر `ready`، على أي استحقاق: القاعدة بتجاوب `delete` من غير ما
 * تسأل عن محاولة حية أو موعد. أثر `ready` ورا المحاولة شكل `inconsistent` (زناد
 * `invoice_pdf_upload_cleanup_guard` بيرفض تحذفه)، فمش من الصفحة. الأثر بيتلاقى عبر
 * `UNIQUE (clinic_id, upload_id)`، فالمحاولة أثر واحد على الأكثر.
 */
const STAMPED_UNKNOWNS = sql`u.state='unknown' AND u.writer_stopped_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM invoice_pdf_artifacts a
    WHERE a.clinic_id=u.clinic_id AND a.upload_id=u.id AND a.state='ready')`;

/**
 * `uploaded` مختمة من غير أي أثر ومن غير محاولة حية، على أي استحقاق: القاعدة بتجاوب `delete`.
 * محاولة حية بترجع `live`، ومن غير ختم أو ورا أثر بترجع `inconsistent`.
 */
const ORPHAN_UPLOADS = sql`u.state='uploaded' AND u.writer_stopped_at IS NOT NULL
  AND NOT ${pdfLiveAttemptSql}
  AND NOT EXISTS (SELECT 1 FROM invoice_pdf_artifacts a WHERE a.clinic_id=u.clinic_id AND a.upload_id=u.id)`;

/**
 * `published` مختمة وراها أثر `expired`، على أي استحقاق: القاعدة بتجاوب `delete` ومعاه الأثر
 * لـ `deleting`. أثر `ready` على مهمة مش نهائية `live_artifact`، ومن غير أثر أو ختم `inconsistent`.
 */
const RETIRED_PUBLICATIONS = sql`u.state='published' AND u.writer_stopped_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM invoice_pdf_artifacts a
    WHERE a.clinic_id=u.clinic_id AND a.upload_id=u.id AND a.state='expired')`;

/**
 * `allocated` من غير الختم، مهلة رفعها عدت، مستحقة ومن غير محاولة حية: القاعدة بتجاوب `unproven`.
 * الختم `inconsistent`، والمحاولة الحية `live`، وغير المستحقة أو اللي مهلتها لسه `waiting`.
 */
const EXPIRED_ALLOCATIONS = sql`u.state='allocated' AND u.writer_stopped_at IS NULL AND ${DEADLINE_PASSED}
  AND ${DUE} AND NOT ${pdfLiveAttemptSql}`;

/** `unknown` من غير الختم، مستحقة ومن غير محاولة حية: القاعدة بتجاوب `unproven`. */
const DUE_UNKNOWNS = sql`u.state='unknown' AND u.writer_stopped_at IS NULL AND ${DUE}
  AND NOT ${pdfLiveAttemptSql}`;

/**
 * قوائم الفحص المستقل على PostgreSQL؛ غير مسجل في تركيب العامل الحالي.
 *
 * كل طريقة جملة واحدة جوه `withTenant` كـ `eyadex_app`، من غير أي قفل، وبتخرج عبر
 * `withPdfDbFailure` فأي خطأ من القاعدة بيوصل مصنّفًا `pdf_db_unavailable`.
 */
export class PgPdfScanStore implements PdfScanStore {
  /**
   * @param db قاعدة البيانات
   */
  constructor(private readonly db: Database) {}

  deletingDue(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readUploadPage(this.db, clinicId, limit, DELETING_DUE));
  }

  stampedUnknowns(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readUploadPage(this.db, clinicId, limit, STAMPED_UNKNOWNS));
  }

  orphanUploads(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readUploadPage(this.db, clinicId, limit, ORPHAN_UPLOADS));
  }

  retiredPublications(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readUploadPage(this.db, clinicId, limit, RETIRED_PUBLICATIONS));
  }

  expiredAllocations(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readUploadPage(this.db, clinicId, limit, EXPIRED_ALLOCATIONS));
  }

  dueUnknowns(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readUploadPage(this.db, clinicId, limit, DUE_UNKNOWNS));
  }

  markerlessJobs(clinicId: string, limit: number): Promise<readonly string[]> {
    return withPdfDbFailure(() => readMarkerlessJobs(this.db, clinicId, limit));
  }

  restoreMarker(clinicId: string, jobId: string): Promise<"restored" | "gone"> {
    return withPdfDbFailure(() => restorePdfMarker(this.db, clinicId, jobId));
  }
}

/**
 * جسم صفحة المحاولات المشترك بين القوائم الست: المحاولة مربوطة بمهمتها، نطاق العيادة، مهمة
 * مش نهائية، شرط القائمة، ثم الترتيب الأقدم موعدًا (والفاضي آخرًا) ثم بالمعرّف، والحد.
 * `invoice_pdf_upload_cleanup (clinic_id, state, cleanup_due_at)` بيخدم البادئة والترتيب، ومفتاح
 * المهمة بيخدم الربط.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param limit حجم الصفحة
 * @param condition شرط القائمة: الصفوف اللي القاعدة بتمرّر عليها بس
 * @returns معرّفات المحاولات بترتيب القراءة
 */
async function readUploadPage(
  db: Database,
  clinicId: string,
  limit: number,
  condition: SqlFragment,
): Promise<readonly string[]> {
  return db.withTenant(clinicId, async (tx) => {
    const rows = await tx.execute<{
      id: string;
    }>(sql`SELECT u.id::text FROM invoice_pdf_upload_attempts u
      JOIN invoice_pdf_jobs j ON j.clinic_id=u.clinic_id AND j.id=u.job_id
      WHERE u.clinic_id=${clinicId} AND ${NOT_TERMINAL_JOB} AND ${condition}
      ORDER BY u.cleanup_due_at NULLS LAST,u.id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  });
}

/**
 * يقرأ صفحة المهام النهائية اللي موعد تنظيفها فاضي وهي مالكة دليل (`OWNS_EVIDENCE`)، بالمعرّف
 * التصاعدي. مفيش موعد يترتّب بيه هنا، فالمعرّف هو الترتيب الوحيد.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param limit حجم الصفحة
 * @returns معرّفات المهام بترتيب القراءة
 */
async function readMarkerlessJobs(
  db: Database,
  clinicId: string,
  limit: number,
): Promise<readonly string[]> {
  return db.withTenant(clinicId, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`SELECT j.id::text FROM invoice_pdf_jobs j
      WHERE j.clinic_id=${clinicId} AND ${TERMINAL_JOB} AND j.cleanup_due_at IS NULL AND ${OWNS_EVIDENCE}
      ORDER BY j.id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  });
}

/**
 * يرجّع موعدًا مستحقًا لمهمة نهائية فقدته وهي مالكة دليل: `UPDATE` واحدة شرطها كله في `WHERE`
 * — العيادة، المعرّف (مربوط ومحوّل في الجملة)، حالة نهائية، موعد فاضي، ودليل مش `deleted` —
 * وبتكتب `cleanup_due_at` على ساعة القاعدة، فزيارة المهمة بعدها بتلقاه مستحق فتسوّيه.
 *
 * `RETURNING id` بصف واحد `restored`؛ صفر صفوف `gone`، ودي إجابة متوقعة مش خطأ: مفيش حاجة
 * اتقررت تحت قفل، وفحص تاني ممكن يكون رجّع الموعد الأول. القفل الوحيد هو صف المهمة اللي
 * بتتكتب. `invoice_pdf_capacity` ما بتتلمسش: المهمة النهائية ما بتغيّر سعة، وزندها مش بيكتب
 * ليها حاجة. صف مش مرئي تحت النطاق بيرجع صفر صفوف.
 *
 * @param db قاعدة البيانات
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة كما اتدى للنداء
 * @returns `restored` أو `gone`
 */
async function restorePdfMarker(
  db: Database,
  clinicId: string,
  jobId: string,
): Promise<"restored" | "gone"> {
  return db.withTenant(clinicId, async (tx) => {
    const rows =
      await tx.execute(sql`UPDATE invoice_pdf_jobs AS j SET cleanup_due_at=clock_timestamp()
      WHERE j.clinic_id=${clinicId} AND j.id=${jobId}::uuid AND ${TERMINAL_JOB}
        AND j.cleanup_due_at IS NULL AND ${OWNS_EVIDENCE}
      RETURNING j.id`);
    return rows.length === 1 ? "restored" : "gone";
  });
}

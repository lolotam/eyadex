import { PDF_SWEEP_PAGE, pdfCleanupDelays } from "./domain/pdf-cleanup-delays.ts";
import { PDF_SWEEP_CATEGORIES, type PdfSweepCategory } from "./pdf-schedule-policy.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupDelays, PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfExpiryStore } from "./ports/pdf-expiry-store.ts";
import { assertPdfVisitNotAborted, visitPdfJob } from "./visit-pdf-job.ts";

/**
 * مراحل المسح معاد تصديرها من سياسة الجدولة: معرّفة هناك مرة واحدة، وبتتلقا هنا جنب المسح
 * اللي بيمشي عليها.
 */
export { PDF_SWEEP_CATEGORIES, type PdfSweepCategory };

/** اعتمادات المسح: المخزنان ومخزن الكائنات، والزمنان الاختياريان. */
export interface PdfEvidenceSweepDeps {
  readonly expiry: PdfExpiryStore;
  readonly cleanup: PdfCleanupStore;
  readonly blobs: PdfBlobStore;
  /** زمن إعادة فحص الصف غير المثبت؛ `PDF_UNPROVEN_RECHECK_MS` لو ناقص. */
  readonly recheckMs?: number;
  /** زمن تسوية صف `deleting`؛ `PDF_DELETE_RECONCILE_MS` لو ناقص. */
  readonly reconcileMs?: number;
}

/**
 * تقرير زيارة واحدة لعيادة: أعداد بس. ما بيشيل معرّف ولا مفتاح ولا نص خطأ، فالنص
 * اللي بيتسجَّل منه (P4b-3d) ما بيوصّلش بيانات عيادة.
 */
export interface PdfSweepReport {
  expired: number;
  anomalies: number;
  jobsVisited: number;
  deleted: number;
  stillPresent: number;
  storeFailed: number;
  rechecked: number;
  markersCleared: number;
  markersMoved: number;
}

/**
 * صفحة واحدة من مرحلة واحدة (ADR-0043 §5): تقرير اللي اتعمل فيها، وعدد الصفوف اللي القائمة
 * سمّتها، وهل بعدها صفحة. أعداد بس، زي التقرير نفسه.
 */
export interface PdfSweepPage {
  readonly report: PdfSweepReport;
  /** الصفوف اللي القائمة سمّتها، حتى لو فشل مخزن وقّف الزيارة قبل ما تخلصهم. */
  readonly listed: number;
  /** الصفحة اتملاست، فالجدولة بتعرف إن وراها صفحة. */
  readonly more: boolean;
}

/** مسح أدلة لعيادة واحدة تحت إشارة توقف المشرف. */
export interface PdfEvidenceSweep {
  /**
   * @param clinicId معرّف العيادة
   * @param signal إيقاف الزيارة
   * @returns تقرير الأعداد
   * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
   */
  sweep(clinicId: string, signal: AbortSignal): Promise<PdfSweepReport>;

  /**
   * صفحة واحدة من مرحلة واحدة. الجدولة بتحتاج توزيع المسح على لفّات صغيرة، فكل نداء بيقرا
   * صفحة واحدة من مرحلة واحدة بدل ما يعدي على المرحلتين ورا بعض؛ الزيارة نفسها والترتيب
   * جوّا المرحلة زي `sweep` بالظبط.
   *
   * المرحلة بتتفحص قبل أي حاجة: مرحلة مش من `PDF_SWEEP_CATEGORIES` خطأ برمجة في المتصل،
   * فلا الإشارة بيتفحص ولا مخزن بيتقرا قبلها.
   *
   * @param clinicId معرّف العيادة
   * @param category مرحلة المسح: `expiry` أو `jobs`
   * @param signal إيقاف الزيارة
   * @returns الصفحة: تقريرها، وعدد المُدرَج، وهل بعدها صفحة
   * @throws TypeError برمز `invalid_pdf_category` لو المرحلة مش من `PDF_SWEEP_CATEGORIES`
   * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
   */
  sweepPage(
    clinicId: string,
    category: PdfSweepCategory,
    signal: AbortSignal,
  ): Promise<PdfSweepPage>;
}

function zeroReport(): PdfSweepReport {
  return {
    expired: 0,
    anomalies: 0,
    jobsVisited: 0,
    deleted: 0,
    stillPresent: 0,
    storeFailed: 0,
    rechecked: 0,
    markersCleared: 0,
    markersMoved: 0,
  };
}

/**
 * بيرفض المرحلة الغريبة قبل أي فحص إشارة أو قراءة مخزن. دي خطأ برمجة في المتصل مش حالة
 * تشغيل: ما بتستناش الإشارة تقف ولا بيتقرا مخزن ليها.
 *
 * @param category المرحلة كما اتدت
 * @throws TypeError برمز `invalid_pdf_category` لو المرحلة مش من `PDF_SWEEP_CATEGORIES`
 */
function assertSweepCategory(category: PdfSweepCategory): void {
  if (!(PDF_SWEEP_CATEGORIES as readonly string[]).includes(category)) {
    throw new TypeError("invalid_pdf_category");
  }
}

/**
 * يبني مسح أدلة عيادة واحدة (ADR-0042). الزيارة: صفحة الانتهاء الأول (كل مرشّح بيتنفَّى)،
 * ثم صفحة المهام النهائية المستحقة (كل مهمة زيارة المهمة المشتركة: محاولاتها بالترتيب عبر
 * الخطوة المقفولة وبروتوكول الحذف، وبعدين موعدها). المسح ما بيمسك معاملة ولا قفل عبر نداء
 * مخزن، وما بيسجّل حاجة.
 *
 * فشل مخزن واحد (`PdfCauseError` من `delete` أو `exists`) بيعيد جدولة صفه وبيرجع تقريره
 * فورًا: المهمة دي ما بتتسوّاش، وما بتتزور محاولة ولا مهمة تانية، لأن نداء تحكم فاشل
 * ممكن يمسك الطلب ثلاثين ثانية. أي خطا تاني من نداء مخزن بيرجع كما هو.
 *
 * @param deps الاعتمادات
 * @returns المسح
 * @throws TypeError لو أحد الزمنين المعطوين مش عدد صحيح آمن موجب
 */
export function createPdfEvidenceSweep(deps: PdfEvidenceSweepDeps): PdfEvidenceSweep {
  const delays: PdfCleanupDelays = pdfCleanupDelays(deps.recheckMs, deps.reconcileMs);
  return {
    async sweep(clinicId, signal) {
      assertPdfVisitNotAborted(signal);
      const report = zeroReport();
      await expireDueArtifacts(deps.expiry, clinicId, report, signal);
      await visitDueJobs(deps, delays, clinicId, report, signal);
      return report;
    },
    async sweepPage(clinicId, category, signal) {
      assertSweepCategory(category);
      assertPdfVisitNotAborted(signal);
      const report = zeroReport();
      const listed =
        category === "expiry"
          ? await expireDueArtifacts(deps.expiry, clinicId, report, signal)
          : await visitDueJobs(deps, delays, clinicId, report, signal);
      return { report, listed, more: listed === PDF_SWEEP_PAGE };
    },
  };
}

/** المرحلة الأولى: صفحة الانتهاء، كل مرشّح بالترتيب اللي اتقرا به. */
async function expireDueArtifacts(
  expiry: PdfExpiryStore,
  clinicId: string,
  report: PdfSweepReport,
  signal: AbortSignal,
): Promise<number> {
  const candidates = await expiry.dueArtifacts(clinicId, PDF_SWEEP_PAGE);
  assertPdfVisitNotAborted(signal);
  for (const candidate of candidates) {
    assertPdfVisitNotAborted(signal);
    const decision = await expiry.expire(clinicId, candidate);
    assertPdfVisitNotAborted(signal);
    if (decision.kind === "expire") report.expired += 1;
    else if (decision.kind === "anomaly") report.anomalies += 1;
  }
  return candidates.length;
}

/**
 * المرحلة الثانية: صفحة المهام النهائية المستحقة. كل مهمة بتاخد زيارة المهمة المشتركة؛
 * فشل مخزن بيوقف الزيارة كلها من هنا: المهمة ما بتتسوّاش واللي بعدها ما بتتزورش.
 */
async function visitDueJobs(
  deps: PdfEvidenceSweepDeps,
  delays: PdfCleanupDelays,
  clinicId: string,
  report: PdfSweepReport,
  signal: AbortSignal,
): Promise<number> {
  const jobs = await deps.cleanup.dueJobs(clinicId, PDF_SWEEP_PAGE);
  assertPdfVisitNotAborted(signal);
  for (const jobId of jobs) {
    if (await visitPdfJob(deps, clinicId, jobId, delays, report, signal)) break;
  }
  // The listing is the page's own fact, so it is answered even when a store failure stopped the visit.
  return jobs.length;
}

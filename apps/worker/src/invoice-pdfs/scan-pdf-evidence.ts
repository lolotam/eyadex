import { PDF_SWEEP_PAGE, pdfCleanupDelays } from "./domain/pdf-cleanup-delays.ts";
import { PDF_SCAN_CATEGORIES, type PdfScanCategory } from "./pdf-schedule-policy.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupDelays, PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import { assertPdfVisitNotAborted, visitPdfJob, visitPdfUpload } from "./visit-pdf-job.ts";

/**
 * قوائم الفحص المستقل معاد تصديرها من سياسة الجدولة: معرّفة هناك مرة واحدة، وبتتلقا هنا
 * جنب الفحص اللي بيمشي عليها.
 */
export { PDF_SCAN_CATEGORIES, type PdfScanCategory };

/** اعتمادات الفحص المستقل: مخزن القوائم، مخزن التنظيف، مخزن الكائنات، والزمنان الاختياريان. */
export interface PdfEvidenceScanDeps {
  readonly cleanup: PdfCleanupStore;
  readonly scans: PdfScanStore;
  readonly blobs: PdfBlobStore;
  /** زمن إعادة فحص الصف غير المثبت؛ `PDF_UNPROVEN_RECHECK_MS` لو ناقص. */
  readonly recheckMs?: number;
  /** زمن تسوية صف `deleting`؛ `PDF_DELETE_RECONCILE_MS` لو ناقص. */
  readonly reconcileMs?: number;
}

/**
 * تقرير زيارة واحدة لعيادة: عشرة أعداد بس. ما بيشيل معرّف ولا مفتاح ولا نص خطأ، فالنص
 * اللي بيتسجَّل منه (P4b-3d) ما بيوصّلش بيانات عيادة. الأعداد التمانية اللي المسح كمان عنده
 * بنفس معناها؛ `found` و`markersRestored` خاصين بالفحص.
 */
export interface PdfScanReport {
  /** الصفوف اللي القوائم الست سمّتها، بتتنعَد لما القائمة بتتقرا. */
  found: number;
  jobsVisited: number;
  anomalies: number;
  deleted: number;
  stillPresent: number;
  storeFailed: number;
  rechecked: number;
  markersCleared: number;
  markersMoved: number;
  markersRestored: number;
}

/**
 * صفحة واحدة من قائمة واحدة (ADR-0043 §5): تقرير اللي اتعمل فيها، وعدد الصفوف اللي القائمة
 * سمّتها، وهل بعدها صفحة. أعداد بس، زي التقرير نفسه.
 */
export interface PdfScanPage {
  readonly report: PdfScanReport;
  /** الصفوف اللي القائمة سمّتها، حتى لو فشل مخزن وقّف الزيارة قبل ما تخلصهم. */
  readonly listed: number;
  /** الصفحة اتملاست، فالجدولة بتعرف إن وراها صفحة. */
  readonly more: boolean;
}

/** فحص مستقل لأدلة عيادة واحدة تحت إشارة توقف المشرف. */
export interface PdfEvidenceScan {
  /**
   * @param clinicId معرّف العيادة
   * @param signal إيقاف الزيارة
   * @returns تقرير الأعداد
   * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
   */
  scan(clinicId: string, signal: AbortSignal): Promise<PdfScanReport>;

  /**
   * صفحة واحدة من قائمة واحدة. الجدولة بتحتاج توزيع الفحص على لفّات صغيرة، فكل نداء بيقرا
   * قائمة واحدة بدل ما يعدي على القوائم السبع ورا بعض؛ الزيارة نفسها والترتيب جوّا القائمة
   * زي `scan` بالظبط.
   *
   * القائمة بتتفحص قبل أي حاجة: قائمة مش من `PDF_SCAN_CATEGORIES` خطأ برمجة في المتصل،
   * فلا الإشارة بيتفحص ولا مخزن بيتقرا قبلها.
   *
   * @param clinicId معرّف العيادة
   * @param category قائمة الفحص: واحدة من قوائم المحاولات الست، أو `markerlessJobs`
   * @param signal إيقاف الزيارة
   * @returns الصفحة: تقريرها، وعدد المُدرَج، وهل بعدها صفحة
   * @throws TypeError برمز `invalid_pdf_category` لو القائمة مش من `PDF_SCAN_CATEGORIES`
   * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
   */
  scanPage(clinicId: string, category: PdfScanCategory, signal: AbortSignal): Promise<PdfScanPage>;
}

/** قائمة محاولات واحدة: أي قائمة فحص غير `markerlessJobs`، اللي زائرها شكل تاني. */
type PdfUploadListing = Exclude<PdfScanCategory, "markerlessJobs">;

/**
 * القوائم الست بترتيب العقد: الحذف المتقطع الأول، ثم كل شكل بيتحذف، ثم كل شكل بيتنعَد.
 * مأخوذة من `PDF_SCAN_CATEGORIES` من غير ما تتكرر هنا، فالترتيب مش ممكن يختلف.
 */
const UPLOAD_LISTINGS: readonly PdfUploadListing[] = PDF_SCAN_CATEGORIES.filter(
  (category): category is PdfUploadListing => category !== "markerlessJobs",
);

/** ما اتعمل في صفحة واحدة: عدد الصفوف اللي القائمة سمّتها، وهل فشل مخزن وقّفها بدري. */
interface PdfScanVisit {
  readonly listed: number;
  readonly halted: boolean;
}

function zeroReport(): PdfScanReport {
  return {
    found: 0,
    jobsVisited: 0,
    anomalies: 0,
    deleted: 0,
    stillPresent: 0,
    storeFailed: 0,
    rechecked: 0,
    markersCleared: 0,
    markersMoved: 0,
    markersRestored: 0,
  };
}

/**
 * بيرفض القائمة الغريبة قبل أي فحص إشارة أو قراءة مخزن. دي خطأ برمجة في المتصل مش حالة
 * تشغيل: ما بتستناش الإشارة تقف ولا بيتقرا مخزن ليها.
 *
 * @param category القائمة كما اتدت
 * @throws TypeError برمز `invalid_pdf_category` لو القائمة مش من `PDF_SCAN_CATEGORIES`
 */
function assertScanCategory(category: PdfScanCategory): void {
  if (!(PDF_SCAN_CATEGORIES as readonly string[]).includes(category)) {
    throw new TypeError("invalid_pdf_category");
  }
}

/**
 * يبني فحصًا مستقلًا لأدلة عيادة واحدة (ADR-0042): الزائر اللي بيوصل للمحاولات اللي مفيش
 * موعد مهمة بيوصّلها. الزيارة بتقرا القوائم الست بترتيب العقد — كل صف بياخد الخطوة المقفولة
 * وبروتوكول الحذف زي المسح بالظبط — ثم مهام `markerlessJobs`: كل واحدة بيتصلّح موعدها الأول،
 * ولو اتصلّح بتاخد زيارة المهمة المشتركة. الفحص ما بيمسك معاملة ولا قفل عبر نداء مخزن، وما
 * بيسجّل حاجة، وما بيسوّي مهمة إلا جوه زيارة المهمة.
 *
 * الزيارة بتفحص إشارتها قبل أول قراءة وبعد كل نداء منتظر، وبتنتهي بسبب الإشارة. فشل مخزن
 * واحد بيعيد جدولة صفه وبيرجع التقرير فورًا؛ الصفوف اللي الزيارة ما وصلتهاش بتفضل في
 * قوائمها للزيارة اللي بعدها. أي خطا تاني — من قائمة أو خطوة أو تسوية أو إصلاح — بيرجع كما
 * هو، والمتصل هو اللي بيحدّ مدة الزيارة بإشارته.
 *
 * @param deps الاعتمادات
 * @returns الفحص
 * @throws TypeError لو أحد الزمنين المعطوين مش عدد صحيح آمن موجب
 */
export function createPdfEvidenceScan(deps: PdfEvidenceScanDeps): PdfEvidenceScan {
  const delays: PdfCleanupDelays = pdfCleanupDelays(deps.recheckMs, deps.reconcileMs);
  return {
    async scan(clinicId, signal) {
      assertPdfVisitNotAborted(signal);
      const report = zeroReport();
      for (const listing of UPLOAD_LISTINGS) {
        if ((await visitUploadListing(deps, clinicId, delays, listing, report, signal)).halted) {
          return report;
        }
      }
      await visitMarkerlessJobs(deps, clinicId, delays, report, signal);
      return report;
    },
    async scanPage(clinicId, category, signal) {
      assertScanCategory(category);
      assertPdfVisitNotAborted(signal);
      const report = zeroReport();
      const visit =
        category === "markerlessJobs"
          ? await visitMarkerlessJobs(deps, clinicId, delays, report, signal)
          : await visitUploadListing(deps, clinicId, delays, category, report, signal);
      const { listed } = visit;
      return { report, listed, more: listed === PDF_SWEEP_PAGE };
    },
  };
}

/** صفحة محاولات واحدة: بتعدّ اللي اتسرد، وبتزور كل محاولة، وفشل مخزن بيوقفها بدري. */
async function visitUploadListing(
  deps: PdfEvidenceScanDeps,
  clinicId: string,
  delays: PdfCleanupDelays,
  listing: PdfUploadListing,
  report: PdfScanReport,
  signal: AbortSignal,
): Promise<PdfScanVisit> {
  const uploadIds = await deps.scans[listing](clinicId, PDF_SWEEP_PAGE);
  assertPdfVisitNotAborted(signal);
  report.found += uploadIds.length;
  for (const uploadId of uploadIds) {
    if (await visitPdfUpload(deps, clinicId, uploadId, delays, report, signal)) {
      return { listed: uploadIds.length, halted: true };
    }
  }
  return { listed: uploadIds.length, halted: false };
}

/**
 * مهام العيادة اللي فقدت موعدها وهي مالكة دليل. الموعد بيتصلّح الأول بجملة واحدة شرطية؛
 * `gone` مش خطأ (فحص تاني ممكن رجّعه الأول) والمهمة دي ما بتتزورش. اللي اتصلّح بيتنعَد
 * وياخد زيارة المهمة المشتركة، و`settleJob` فيه بيجاوب لأن الموعد بقى مستحق. فشل مخزن
 * جوه الزيارة بيوقف الفحص من هنا.
 */
async function visitMarkerlessJobs(
  deps: PdfEvidenceScanDeps,
  clinicId: string,
  delays: PdfCleanupDelays,
  report: PdfScanReport,
  signal: AbortSignal,
): Promise<PdfScanVisit> {
  const jobs = await deps.scans.markerlessJobs(clinicId, PDF_SWEEP_PAGE);
  assertPdfVisitNotAborted(signal);
  for (const jobId of jobs) {
    assertPdfVisitNotAborted(signal);
    const restored = await deps.scans.restoreMarker(clinicId, jobId);
    assertPdfVisitNotAborted(signal);
    if (restored === "gone") continue;
    report.markersRestored += 1;
    if (await visitPdfJob(deps, clinicId, jobId, delays, report, signal)) {
      return { listed: jobs.length, halted: true };
    }
  }
  return { listed: jobs.length, halted: false };
}

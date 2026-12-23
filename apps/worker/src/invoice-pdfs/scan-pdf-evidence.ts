import { PDF_SWEEP_PAGE, pdfCleanupDelays } from "./domain/pdf-cleanup-delays.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type { PdfCleanupDelays, PdfCleanupStore } from "./ports/pdf-cleanup-store.ts";
import type { PdfScanStore } from "./ports/pdf-scan-store.ts";
import { assertPdfVisitNotAborted, visitPdfJob, visitPdfUpload } from "./visit-pdf-job.ts";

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

/** فحص مستقل لأدلة عيادة واحدة تحت إشارة توقف المشرف. */
export interface PdfEvidenceScan {
  /**
   * @param clinicId معرّف العيادة
   * @param signal إيقاف الزيارة
   * @returns تقرير الأعداد
   * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
   */
  scan(clinicId: string, signal: AbortSignal): Promise<PdfScanReport>;
}

/** القوائم الست بترتيب العقد: الحذف المتقطع الأول، ثم كل شكل بيتحذف، ثم كل شكل بيتنعَد. */
const UPLOAD_LISTINGS = [
  "deletingDue",
  "stampedUnknowns",
  "orphanUploads",
  "retiredPublications",
  "expiredAllocations",
  "dueUnknowns",
] as const;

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
        const uploadIds = await deps.scans[listing](clinicId, PDF_SWEEP_PAGE);
        assertPdfVisitNotAborted(signal);
        report.found += uploadIds.length;
        for (const uploadId of uploadIds) {
          if (await visitPdfUpload(deps, clinicId, uploadId, delays, report, signal)) return report;
        }
      }
      await visitMarkerlessJobs(deps, clinicId, delays, report, signal);
      return report;
    },
  };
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
): Promise<void> {
  const jobs = await deps.scans.markerlessJobs(clinicId, PDF_SWEEP_PAGE);
  assertPdfVisitNotAborted(signal);
  for (const jobId of jobs) {
    assertPdfVisitNotAborted(signal);
    const restored = await deps.scans.restoreMarker(clinicId, jobId);
    assertPdfVisitNotAborted(signal);
    if (restored === "gone") continue;
    report.markersRestored += 1;
    if (await visitPdfJob(deps, clinicId, jobId, delays, report, signal)) return;
  }
}

import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import {
  PDF_DELETE_RECONCILE_MS,
  PDF_SWEEP_PAGE,
  PDF_UNPROVEN_RECHECK_MS,
} from "./domain/pdf-cleanup-delays.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type {
  PdfCleanupDelays,
  PdfCleanupStore,
  PdfUploadAdvance,
} from "./ports/pdf-cleanup-store.ts";
import type { PdfExpiryStore } from "./ports/pdf-expiry-store.ts";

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

/** مسح أدلة لعيادة واحدة تحت إشارة توقف المشرف. */
export interface PdfEvidenceSweep {
  /**
   * @param clinicId معرّف العيادة
   * @param signal إيقاف الزيارة
   * @returns تقرير الأعداد
   * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
   */
  sweep(clinicId: string, signal: AbortSignal): Promise<PdfSweepReport>;
}

type DeletingAdvance = Extract<PdfUploadAdvance, { kind: "deleting" }>;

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

/** زمن اختياري: عدد صحيح آمن موجب، أو البديل لو ناقص. */
function delayOr(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("invalid_pdf_sweep_delay");
  return value;
}

/**
 * إشارة واقفة بتوقف الزيارة فورًا بسببها، ومن غير تصنيف: بيتفحص عند دخول الزيارة قبل
 * أي قراءة، وقبل كل مرشّح وكل محاولة، وبعد كل نداء مخزن منتظر، فما بيتنادى حاجة بعده —
 * لا تسوية ولا محاولة تانية.
 */
function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

/**
 * يبني مسح أدلة عيادة واحدة (ADR-0042). الزيارة: صفحة الانتهاء الأول (كل مرشّح بيتنفَّى)،
 * ثم صفحة المهام النهائية المستحقة (كل مهمة: محاولاتها بالترتيب عبر الخطوة المقفولة
 * وبروتوكول الحذف، وبعدين موعدها). المسح ما بيمسك معاملة ولا قفل عبر نداء مخزن، وما
 * بيسجّل حاجة.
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
  const delays: PdfCleanupDelays = {
    recheckMs: delayOr(deps.recheckMs, PDF_UNPROVEN_RECHECK_MS),
    reconcileMs: delayOr(deps.reconcileMs, PDF_DELETE_RECONCILE_MS),
  };
  return {
    async sweep(clinicId, signal) {
      assertNotAborted(signal);
      const report = zeroReport();
      await expireDueArtifacts(deps.expiry, clinicId, report, signal);
      await visitDueJobs(deps, delays, clinicId, report, signal);
      return report;
    },
  };
}

/** المرحلة الأولى: صفحة الانتهاء، كل مرشّح بالترتيب اللي اتقرا به. */
async function expireDueArtifacts(
  expiry: PdfExpiryStore,
  clinicId: string,
  report: PdfSweepReport,
  signal: AbortSignal,
): Promise<void> {
  const candidates = await expiry.dueArtifacts(clinicId, PDF_SWEEP_PAGE);
  assertNotAborted(signal);
  for (const candidate of candidates) {
    assertNotAborted(signal);
    const decision = await expiry.expire(clinicId, candidate);
    assertNotAborted(signal);
    if (decision.kind === "expire") report.expired += 1;
    else if (decision.kind === "anomaly") report.anomalies += 1;
  }
}

/**
 * المرحلة الثانية: صفحة المهام. محاولات كل مهمة بالترتيب، ثم `settleJob` بعد آخر محاولة
 * وقبل المهمة اللي بعدها. فشل مخزن بيوقف الزيارة كلها من هنا: المهمة ما بتتسوّاش.
 */
async function visitDueJobs(
  deps: PdfEvidenceSweepDeps,
  delays: PdfCleanupDelays,
  clinicId: string,
  report: PdfSweepReport,
  signal: AbortSignal,
): Promise<void> {
  const jobs = await deps.cleanup.dueJobs(clinicId, PDF_SWEEP_PAGE);
  assertNotAborted(signal);
  for (const jobId of jobs) {
    report.jobsVisited += 1;
    const uploads = await deps.cleanup.jobUploads(clinicId, jobId);
    assertNotAborted(signal);
    let storeFailed = false;
    for (const uploadId of uploads) {
      assertNotAborted(signal);
      const advance = await deps.cleanup.advanceUpload(clinicId, uploadId, delays);
      assertNotAborted(signal);
      if (advance.kind === "unproven") {
        report.rechecked += 1;
      } else if (advance.kind === "left") {
        if (advance.reason === "inconsistent" || advance.reason === "missing") {
          report.anomalies += 1;
        }
      } else if (
        await reconcileUpload(deps, clinicId, uploadId, advance, delays.reconcileMs, report, signal)
      ) {
        storeFailed = true;
        break;
      }
    }
    if (storeFailed) return;
    const settled = await deps.cleanup.settleJob(clinicId, jobId);
    assertNotAborted(signal);
    if (settled.kind === "settled") {
      if (settled.marker === "cleared") report.markersCleared += 1;
      else if (settled.marker === "moved") report.markersMoved += 1;
    }
  }
}

/**
 * بروتوكول الحذف لمحاولة وصلت `deleting`، خارج أي معاملة. المفتاح بيتحسب تاني من معرّفات
 * الصف؛ لو اختلف عن مفتاح الصف فده شذوذ وما بيتتبعت حاجة للمخزن ولا بيتنعَد حاجة. غير كده
 * `DELETE` (الغياب نجاح) ثم `HEAD` بنفس المفتاح ونفس الإشارة، والغياب ما بيتصدَّقش إلا
 * لما المخزن نفسه يأكده. كائن غايب بيوصل `finishDeletion`؛ كائن موجود أو فشل مخزن
 * (`PdfCauseError`) بيوصّلوا `rescheduleDeletion` بالزمن نفسه.
 *
 * نداء المخزن اللي فشل والإشارة واقفة بيرجع سبب الإشارة كما هو، مش فشل مخزن.
 *
 * @param deps الاعتمادات
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف المحاولة اللي الزيارة بيزورها؛ إجابة الخطوة ما بتحملوش
 * @param advance إجابة `deleting` بتاعة المحاولة دي
 * @param reconcileMs زمن التسوية بالمللي ثانية
 * @param report تقرير الزيارة
 * @param signal إيقاف الزيارة
 * @returns `true` لو المخزن فشل والزيارة لازم توقف
 */
async function reconcileUpload(
  deps: PdfEvidenceSweepDeps,
  clinicId: string,
  uploadId: string,
  advance: DeletingAdvance,
  reconcileMs: number,
  report: PdfSweepReport,
  signal: AbortSignal,
): Promise<boolean> {
  const key = pdfStorageKey(clinicId, advance.jobId, uploadId);
  // A key that differs from the row's is an anomaly: nothing goes to the store, nothing is rescheduled.
  if (key !== advance.storageKey) {
    report.anomalies += 1;
    return false;
  }
  let present: boolean;
  try {
    await deps.blobs.delete(key, signal);
    assertNotAborted(signal);
    present = await deps.blobs.exists(key, signal);
    assertNotAborted(signal);
  } catch (error) {
    assertNotAborted(signal);
    if (!(error instanceof PdfCauseError)) throw error;
    await deps.cleanup.rescheduleDeletion(clinicId, uploadId, reconcileMs);
    assertNotAborted(signal);
    report.storeFailed += 1;
    return true;
  }
  if (present) {
    await deps.cleanup.rescheduleDeletion(clinicId, uploadId, reconcileMs);
    assertNotAborted(signal);
    report.stillPresent += 1;
    return false;
  }
  const finished = await deps.cleanup.finishDeletion(clinicId, uploadId);
  assertNotAborted(signal);
  if (finished === "applied") report.deleted += 1;
  return false;
}

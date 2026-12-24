import { PdfCauseError, pdfStorageKey } from "./domain/pdf-artifact.ts";
import type { PdfBlobStore } from "./ports/pdf-blob-store.ts";
import type {
  PdfCleanupDelays,
  PdfCleanupStore,
  PdfUploadAdvance,
} from "./ports/pdf-cleanup-store.ts";

/**
 * الاعتمادات اللي الشغل المشترك محتاجه: مخزن التنظيف ومخزن الكائنات. تقرير الزائر ومخزنه
 * الإضافي مش من هنا، فالمسح والفحص المستقل بيمرّروا اعتماداتهم كما هي.
 */
export interface PdfVisitDeps {
  readonly cleanup: PdfCleanupStore;
  readonly blobs: PdfBlobStore;
}

/**
 * الأعداد الثمانية اللي الزيارة المشتركة بتحرّكها، ونفس معناها في تقرير المسح وتقرير الفحص:
 * المهام المزورة، الشذوذ، المحذوف، لسه موجود، فشل المخزن، إعادة الفحص، والمواعيد المشطوبة
 * والمتحرّكة. التقريرين فيهما نفس الحقول، فبيتعدّوا في مكانهم مباشرة.
 */
export interface PdfVisitCounts {
  jobsVisited: number;
  anomalies: number;
  deleted: number;
  stillPresent: number;
  storeFailed: number;
  rechecked: number;
  markersCleared: number;
  markersMoved: number;
}

type DeletingAdvance = Extract<PdfUploadAdvance, { kind: "deleting" }>;

/**
 * إشارة واقفة بتوقف الزيارة فورًا بسببها، ومن غير تصنيف: بيتفحص عند دخول الزائر قبل أي قراءة،
 * وقبل كل مرشّح وكل محاولة، وبعد كل نداء مخزن منتظر، فما بيتنادى حاجة بعده — لا تسوية ولا
 * محاولة تانية. الزائرين الاتنين (المسح والفحص المستقل) بيستخدموها، فما فيش نسخة تانية منها.
 *
 * @param signal إيقاف الزيارة
 * @throws سبب الإشارة لو واقفة
 */
export function assertPdfVisitNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

/**
 * زيارة مهمة واحدة كما المسح بيشتغل اليوم: بتحسب المهمة زيارة، وتقرأ محاولاتها بترتيب
 * المحاولة، وتاخد كل واحدة عبر الخطوة المقفولة وبروتوكول الحذف، وبعدين بتسوّي موعد المهمة.
 * فشل مخزن بيوقف الزيارة كلها من هنا: الصف بيتعاد جدولته، والمهمة ما بتتسوّاش، ومحاولة ولا
 * مهمة تانية ما بتتزورش، لأن نداء تحكم فاشل ممكن يمسك الطلب ثلاثين ثانية.
 *
 * @param deps الاعتمادات
 * @param clinicId معرّف العيادة
 * @param jobId معرّف المهمة
 * @param delays زمنا إعادة الفحص والتسوية
 * @param counts أعداد الزيارة؛ بتتحدَّث في مكانها
 * @param signal إيقاف الزيارة
 * @returns `true` لو المخزن فشل والزيارة لازم توقف
 * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
 */
export async function visitPdfJob(
  deps: PdfVisitDeps,
  clinicId: string,
  jobId: string,
  delays: PdfCleanupDelays,
  counts: PdfVisitCounts,
  signal: AbortSignal,
): Promise<boolean> {
  assertPdfVisitNotAborted(signal);
  counts.jobsVisited += 1;
  const uploads = await deps.cleanup.jobUploads(clinicId, jobId);
  assertPdfVisitNotAborted(signal);
  for (const uploadId of uploads) {
    if (await visitPdfUpload(deps, clinicId, uploadId, delays, counts, signal)) return true;
  }
  // The last upload's own check can be stale by now: a stop that arrived after it starts no new write.
  assertPdfVisitNotAborted(signal);
  const settled = await deps.cleanup.settleJob(clinicId, jobId);
  assertPdfVisitNotAborted(signal);
  if (settled.kind === "settled") {
    if (settled.marker === "cleared") counts.markersCleared += 1;
    else if (settled.marker === "moved") counts.markersMoved += 1;
  }
  return false;
}

/**
 * محاولة رفع واحدة عبر الخطوة المقفولة ثم، لو وصلت `deleting`، بروتوكول الحذف. إجابة `unproven`
 * بتتنعَد إعادة فحص، و`left` بـ `inconsistent` أو `missing` بتتنعَد شذوذ، وكل `left` تانية
 * ما بتنعَدش: الصف قاعدة سابته وزيارة ما بتحرّكهوش.
 *
 * @param deps الاعتمادات
 * @param clinicId معرّف العيادة
 * @param uploadId معرّف محاولة الرفع
 * @param delays زمنا إعادة الفحص والتسوية
 * @param counts أعداد الزيارة؛ بتتحدَّث في مكانها
 * @param signal إيقاف الزيارة
 * @returns `true` لو المخزن فشل والزيارة لازم توقف
 * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
 */
export async function visitPdfUpload(
  deps: PdfVisitDeps,
  clinicId: string,
  uploadId: string,
  delays: PdfCleanupDelays,
  counts: PdfVisitCounts,
  signal: AbortSignal,
): Promise<boolean> {
  assertPdfVisitNotAborted(signal);
  const advance = await deps.cleanup.advanceUpload(clinicId, uploadId, delays);
  assertPdfVisitNotAborted(signal);
  if (advance.kind === "unproven") {
    counts.rechecked += 1;
    return false;
  }
  if (advance.kind === "left") {
    if (advance.reason === "inconsistent" || advance.reason === "missing") {
      counts.anomalies += 1;
    }
    return false;
  }
  return reconcilePdfUpload(deps, clinicId, uploadId, advance, delays.reconcileMs, counts, signal);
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
 * @param counts أعداد الزيارة؛ بتتحدَّث في مكانها
 * @param signal إيقاف الزيارة
 * @returns `true` لو المخزن فشل والزيارة لازم توقف
 * @throws سبب الإشارة لو اتوقفت الزيارة، و`TypeError` أو `RangeError` من نداء مخزن كما هو
 */
export async function reconcilePdfUpload(
  deps: PdfVisitDeps,
  clinicId: string,
  uploadId: string,
  advance: DeletingAdvance,
  reconcileMs: number,
  counts: PdfVisitCounts,
  signal: AbortSignal,
): Promise<boolean> {
  assertPdfVisitNotAborted(signal);
  const key = pdfStorageKey(clinicId, advance.jobId, uploadId);
  // A key that differs from the row's is an anomaly: nothing goes to the store, nothing is rescheduled.
  if (key !== advance.storageKey) {
    counts.anomalies += 1;
    return false;
  }
  let present: boolean;
  try {
    await deps.blobs.delete(key, signal);
    assertPdfVisitNotAborted(signal);
    present = await deps.blobs.exists(key, signal);
    assertPdfVisitNotAborted(signal);
  } catch (error) {
    assertPdfVisitNotAborted(signal);
    if (!(error instanceof PdfCauseError)) throw error;
    await deps.cleanup.rescheduleDeletion(clinicId, uploadId, reconcileMs);
    assertPdfVisitNotAborted(signal);
    counts.storeFailed += 1;
    return true;
  }
  if (present) {
    await deps.cleanup.rescheduleDeletion(clinicId, uploadId, reconcileMs);
    assertPdfVisitNotAborted(signal);
    counts.stillPresent += 1;
    return false;
  }
  const finished = await deps.cleanup.finishDeletion(clinicId, uploadId);
  assertPdfVisitNotAborted(signal);
  if (finished === "applied") counts.deleted += 1;
  return false;
}

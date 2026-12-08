/** حالة محاولة الرفع في دفتر أدلة الـ PDF. */
export type PdfUploadState =
  "allocated" | "unknown" | "uploaded" | "published" | "deleting" | "deleted";

/** حالة الأثر المنشور في دفتر أدلة الـ PDF. */
export type PdfArtifactState = "ready" | "expired" | "deleting" | "deleted";

/**
 * الانتقالات المسموحة لمحاولة الرفع.
 *
 * الجدول أقصر من حراسات القاعدة: القاعدة بتسمح والقاعدة كمان بتنفّذ، لكن
 * المسار المعتمد هنا هو `deleting` قبل `deleted` عشان أثر الحذف يفضل متسجل.
 * `published` حالة نهائية ما بترجعش لحالة حية، و`deleted` نهائية تمامًا.
 */
export const PDF_UPLOAD_TRANSITIONS: Readonly<Record<PdfUploadState, readonly PdfUploadState[]>> = {
  allocated: ["uploaded", "unknown", "deleting"],
  unknown: ["deleting"],
  uploaded: ["published", "deleting"],
  published: ["deleting"],
  deleting: ["deleted"],
  deleted: [],
};

/**
 * الانتقالات المسموحة للأثر المنشور.
 *
 * الأثر المنشور ما بيرجعش `ready` تاني، و`deleted` نهائية تمامًا.
 * `ready` بينزل `deleting` قبل `deleted`. التقاعد بيحصل في معاملة واحدة: تحديث المهمة
 * بيشيل `ready_until`، والأثر لازم يسيب `ready` قبل ما محاولة الرفع `published`
 * تقدر تدخل `deleting`.
 */
export const PDF_ARTIFACT_TRANSITIONS: Readonly<
  Record<PdfArtifactState, readonly PdfArtifactState[]>
> = {
  ready: ["expired", "deleting"],
  expired: ["deleting"],
  deleting: ["deleted"],
  deleted: [],
};

/**
 * يفحص لو الانتقال بين حالتين محاولة مسموح.
 *
 * تكرار الحالة نفسها تغيير صفر مسموح.
 *
 * الفحص للحالات بس: حراسات القاعدة (`pdf_upload_live_artifact`، `pdf_deleted_terminal`،
 * `pdf_cleanup_terminal`) لسه شغالة، فـ `true` هنا مش كفاية عشان الكتابة تنجح.
 *
 * @param from الحالة الحالية
 * @param to الحالة المطلوبة
 * @returns `true` لو الانتقال مسموح
 */
export function pdfUploadTransitionAllowed(from: PdfUploadState, to: PdfUploadState): boolean {
  return from === to || PDF_UPLOAD_TRANSITIONS[from].includes(to);
}

/**
 * يفحص لو الانتقال بين حالتين أثر مسموح.
 *
 * تكرار الحالة نفسها تغيير صفر مسموح.
 *
 * الفحص للحالات بس: حراسات القاعدة (`pdf_deleted_terminal`، `pdf_cleanup_terminal`) لسه
 * شغالة، فـ `true` هنا مش كفاية عشان الكتابة تنجح.
 *
 * @param from الحالة الحالية
 * @param to الحالة المطلوبة
 * @returns `true` لو الانتقال مسموح
 */
export function pdfArtifactTransitionAllowed(
  from: PdfArtifactState,
  to: PdfArtifactState,
): boolean {
  return from === to || PDF_ARTIFACT_TRANSITIONS[from].includes(to);
}

/**
 * يعكس تاريخ انتهاء الأثر على تاريخ انتهاء المهمة.
 *
 * المهمة `ready` لازم يحمل نفس `expires_at` بتاع الأثر بالظبط؛ مفيش إعادة
 * حساب ولا تقريب، والقاعدة بتفرض نفس اللحظة في الكتابة الواحدة.
 *
 * @param expiresAt تاريخ انتهاء الأثر
 * @returns نفس التاريخ من غير أي تعديل
 */
export function pdfReadyUntil(expiresAt: Date | null): Date {
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
    throw new TypeError("pdf_ready_until_missing");
  }
  return expiresAt;
}

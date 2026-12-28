import type { PdfFailureCode } from "./pdf-job-failure.ts";

/** أقصى حجم مسموح لنص الـ PDF الصريح بالبايت: خمسة ميغابايت. */
export const PDF_ARTIFACT_MAX_PLAIN_BYTES = 5_242_880;

/** مقطع معرّف واحد: UUID نصي صغير بالشكل اللي `uuid::text` بيطلّعه في القاعدة. */
const UUID_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** شكل المفتاح المسموح: عيادة ثم `invoice-pdfs` ثم المهمة ثم محاولة الرفع. */
const PDF_STORAGE_KEY = new RegExp(
  `^clinic/${UUID_SEGMENT}/invoice-pdfs/${UUID_SEGMENT}/${UUID_SEGMENT}$`,
);

/** أسباب الفشل الثابتة: دي اللي بيوصّلها المحوّل ومخزن الكائنات. */
export const PDF_FAILURE_CAUSES = [
  "pdf_busy",
  "pdf_store_unavailable",
  "pdf_store_rejected",
  "pdf_store_misconfigured",
  "pdf_db_unavailable",
  "pdf_lease_lost",
  "pdf_lease_aborted",
  "pdf_invalid_model",
  "pdf_size_limit",
  "pdf_cancelled",
  "pdf_render_failed",
  "pdf_renderer_unavailable",
] as const;

/** سبب فشل معروف برمز ثابت. */
export type PdfFailureCause = (typeof PDF_FAILURE_CAUSES)[number];

/** رموز السجل الثابتة: بتكشف السبب الحقيقي ورا الرمز العام. */
export const PDF_FAILURE_LOG_CODES = [
  "pdf_store_rejected",
  "pdf_store_misconfigured",
  "pdf_failure_unmapped",
  "pdf_render_failed",
  "pdf_renderer_unavailable",
] as const;

/** رمز سجل ثابت بيكشف السبب الحقيقي. */
export type PdfFailureLogCode = (typeof PDF_FAILURE_LOG_CODES)[number];

/** نتيجة التصنيف: الرمز العام المسموح ورمز السجل. */
export type PdfFailureMapping = {
  readonly code: PdfFailureCode;
  readonly logCode: PdfFailureLogCode | null;
};

/** التصنيف ومعاه الخطأ الأصلي، عشان السجل يقدر يوريه في حالة عدم التطابق. */
export type PdfFailureDecision = PdfFailureMapping & { readonly original: unknown };

/**
 * يبني مفتاح التخزين الحتمي لمحاولة رفع واحدة.
 *
 * المفتاح نفسه هو اللي `invoice_pdf_upload_attempts.storage_key` بيتحقق منه في القاعدة،
 * فالتسلسل لازم يفضل: العيادة، ثم `invoice-pdfs`، ثم المهمة، ثم المحاولة.
 *
 * المفتاح بيتحقق منه قبل ما يرجع، عشان أي معرّف مش UUID يتوقف هنا بدل ما يطلع للمخزن.
 *
 * @param clinicId معرّف العيادة مالكة المحاولة
 * @param jobId معرّف مهمة PDF
 * @param uploadId معرّف محاولة الرفع
 * @returns المفتاح الحتمي للمخزن
 */
export function pdfStorageKey(clinicId: string, jobId: string, uploadId: string): string {
  const key = `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
  if (!isPdfStorageKey(key)) throw new TypeError("invalid_pdf_key");
  return key;
}

/**
 * يفحص المفتاح مقابل سياسة البادئة، من غير أي اتصال بالمخزن.
 *
 * @param key المفتاح المرشّح
 * @returns `true` لو المفتاح بالشكل المسموح بالظبط
 */
export function isPdfStorageKey(key: string): boolean {
  return PDF_STORAGE_KEY.test(key);
}

/**
 * يتحقق من طول النص الصريح للأثر ويقبله كـ `byte_length`.
 *
 * الطول المسجل هو الطول الصريح (`SealedFile.plainLength`) مش الطول المخزّن؛
 * النص المشفّر أكبر من الصريح دايمًا. الحدّ الأعلى مطابق لحدّ المولّد: خمسة ميغابايت.
 *
 * @param plainLength طول النص الصريح بالبايت
 * @returns نفس الطول بعد التحقق
 */
export function pdfArtifactByteLength(plainLength: number): number {
  if (
    !Number.isSafeInteger(plainLength) ||
    plainLength < 1 ||
    plainLength > PDF_ARTIFACT_MAX_PLAIN_BYTES
  ) {
    throw new RangeError("pdf_artifact_byte_length");
  }
  return plainLength;
}

/**
 * خطأ مصنّف برمز سبب ثابت؛ التصنيف بيقراه بدل ما يفحص الرسالة.
 */
export class PdfCauseError extends Error {
  override readonly name = "PdfCauseError";
  /** السبب الثابت اللي اتصنّف بيه الخطأ. */
  readonly pdfCause: PdfFailureCause;

  /**
   * @param cause السبب الثابت للفشل
   * @param options الخطأ الأصلي كـ `cause`؛ رسالة الخطأ تفضل الرمز وحده
   */
  constructor(cause: PdfFailureCause, options?: ErrorOptions) {
    super(cause, options);
    this.pdfCause = cause;
  }
}

const MAPPINGS: Readonly<Record<PdfFailureCause, PdfFailureMapping>> = {
  pdf_busy: { code: "store_unavailable", logCode: null },
  pdf_store_unavailable: { code: "store_unavailable", logCode: null },
  pdf_store_rejected: { code: "store_unavailable", logCode: "pdf_store_rejected" },
  pdf_store_misconfigured: { code: "store_unavailable", logCode: "pdf_store_misconfigured" },
  pdf_db_unavailable: { code: "db_unavailable", logCode: null },
  pdf_lease_lost: { code: "lease_expired", logCode: null },
  pdf_lease_aborted: { code: "lease_expired", logCode: null },
  pdf_invalid_model: { code: "invalid_model", logCode: null },
  pdf_size_limit: { code: "size_limit", logCode: null },
  pdf_cancelled: { code: "cancelled", logCode: null },
  // A failed render and a poisoned renderer instance are both retryable, but the ledger has no
  // pause state: once P4b-3 emits them, the log code is the only place the difference survives.
  pdf_render_failed: { code: "store_unavailable", logCode: "pdf_render_failed" },
  pdf_renderer_unavailable: { code: "store_unavailable", logCode: "pdf_renderer_unavailable" },
};

/**
 * يغلّف أي خطأ يخرج من محوّل PostgreSQL برمز ثابت، عشان السجل ما يحملش تفاصيل الاتصال.
 *
 * الخطأ المصنّف وخطأ البرمجة (`TypeError` و`RangeError`) بيرجعوا كما هما: الأول معناه إن
 * التصنيف حصل في مكانه، والتاني خلل ثابت يستحق تحقيق مش إعادة محاولة. أي حاجة تانية — انقطاع
 * اتصال، خطأ من القاعدة، إقرار `COMMIT` ضايع — بتتغلّف كـ `pdf_db_unavailable` مع الأصل
 * محفوظ في `cause`. بيتطبّق على حدود المحوّل حولّ النداء كله، فيشمل كمان خطأ اترفع جوه إعادة
 * قراءة.
 *
 * @param error الخطأ كما وصل من المحوّل
 * @returns نفس الخطأ لو مصنّف أو خلل برمجة، وإلا `PdfCauseError` بـ `pdf_db_unavailable`
 */
export function pdfDbFailure(error: unknown): unknown {
  if (error instanceof PdfCauseError || error instanceof TypeError || error instanceof RangeError) {
    return error;
  }
  return new PdfCauseError("pdf_db_unavailable", { cause: error });
}

/**
 * يحوّل سببًا معروفًا لرمز فشل عام مسموح ولرمز سجل ثابت.
 *
 * مفيش ترميز جديد ولا هجرة جديدة: كل الفشل بيرجع لرمز من الكتالوج العام.
 * فشل دائم في المخزن مفيش ليه رمز نهائي، فبياخد `store_unavailable` ويرجع السبب
 * الحقيقي في رمز السجل بدل ما يبان كتعطّل مؤقت. سبب مش معروف بيرمي `TypeError`
 * بدل ما يرجّع undefined.
 *
 * @param cause السبب الثابت للفشل
 * @returns الرمز العام ورمز السجل
 */
export function pdfFailureMapping(cause: PdfFailureCause): PdfFailureMapping {
  if (!Object.hasOwn(MAPPINGS, cause)) throw new TypeError("pdf_failure_cause_unknown");
  return MAPPINGS[cause];
}

/**
 * يصنّف خطأ وصل من المحوّل أو المخزن.
 *
 * الخطأ المصنّف له سبب ثابت، والخطأ الأصلي بيفضل محفوظ جواه كـ `cause` عشان السجل
 * يقدر يوري السبب الحقيقي (رمز الشبكة، حالة HTTP، متغيرات الإعداد) من غير ما يوسّع
 * رسالة الخطأ المصنّف. خطأ الإعداد بيوصل من فحص الإقلاع من غير تغليف، فبيتصنّف
 * بالاسم. أي خطأ تاني بيتعامل كسبب غير معروف: بيرجع `store_unavailable` مع
 * `pdf_failure_unmapped` ومعاه الخطأ الأصلي، عشان defect في المحوّل ما يختبئش ورا
 * ثلاث محاولات.
 *
 * @param error الخطأ كما وصل
 * @returns الرمز العام ورمز السجل والخطأ الأصلي
 */
export function pdfFailureFromError(error: unknown): PdfFailureDecision {
  if (error instanceof PdfCauseError && Object.hasOwn(MAPPINGS, error.pdfCause)) {
    return { ...MAPPINGS[error.pdfCause], original: error.cause ?? error };
  }
  // فحص الإقلاع بيرمي خطأ الإعداد قبل ما أي محوّل يغلّفه، والاسم هو الإشارة الوحيدة
  // اللي النطاق يقدر يقراها من غير ما يستورد حزمة الرصد.
  if (error instanceof Error && error.name === "ConfigurationError") {
    return { ...MAPPINGS.pdf_store_misconfigured, original: error };
  }
  return { code: "store_unavailable", logCode: "pdf_failure_unmapped", original: error };
}

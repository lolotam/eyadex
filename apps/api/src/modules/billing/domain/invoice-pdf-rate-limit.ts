/** بُعد واحد بيتعدّ لطلب على مسار PDF الفاتورة؛ نفس شكل اللي limiter العيادة المشترك بياخده. */
export interface InvoicePdfLimitRule {
  readonly route: string;
  readonly dimension: string;
  readonly value: string;
  readonly limit: { readonly max: number; readonly windowMs: number };
}

/**
 * حدود مسار الحالة (خطة P5 §4): حدود هندسية مقترحة لازم تتقاس قبل التفعيل. النافذة ثابتة 60 ثانية.
 */
const STATUS_WINDOW_MS = 60_000;
const STATUS_PER_USER = 60;
const STATUS_PER_CLINIC = 600;

const STATUS_ROUTE = "invoice-pdf-status";

/**
 * بُعدا العدّ لمسار الحالة بالترتيب: المستخدم جوه عيادته الأول، وبعده العيادة. الترتيب مقصود، لأن
 * الـ limiter بيقف عند أول بُعد عدّى حدّه ومابيعدّش اللي بعده، فالمستخدم المحظور ماياكلش نصيب
 * عيادته. القيم معرّفات موثوقة من الجلسة بس، والـ limiter بيخزن HMAC لكل قيمة فمفيش مفتاح شايل
 * رقم خام، ومفيش بُعد للفاتورة ولا لمفتاح.
 *
 * @param ids العيادة والمستخدم الموثوقان
 * @returns البُعدين بالترتيب
 */
export function invoicePdfStatusLimitRules(ids: {
  readonly clinicId: string;
  readonly userId: string;
}): readonly InvoicePdfLimitRule[] {
  return [
    {
      route: STATUS_ROUTE,
      dimension: "user",
      value: `${ids.clinicId}:${ids.userId}`,
      limit: { max: STATUS_PER_USER, windowMs: STATUS_WINDOW_MS },
    },
    {
      route: STATUS_ROUTE,
      dimension: "clinic",
      value: ids.clinicId,
      limit: { max: STATUS_PER_CLINIC, windowMs: STATUS_WINDOW_MS },
    },
  ];
}

const REQUEST_WINDOW_MS = 60_000;
const REQUEST_PER_USER = 10;
const REQUEST_PER_CLINIC = 100;

const REQUEST_ROUTE = "invoice-pdf-request";

/**
 * بُعدا العدّ لمسار الطلب بالترتيب: المستخدم جوه عيادته الأول (10 في الدقيقة)، وبعده العيادة (100).
 * نفس ترتيب مسار الحالة ولسببه؛ مفيش بُعد للفاتورة ولا لمفتاح القصد، وكل طلب بيتعدّ ومعاه الرد
 * على المفتاح المتكرر.
 *
 * @param ids العيادة والمستخدم الموثوقان
 * @returns البُعدين بالترتيب
 */
export function invoicePdfRequestLimitRules(ids: {
  readonly clinicId: string;
  readonly userId: string;
}): readonly InvoicePdfLimitRule[] {
  return [
    {
      route: REQUEST_ROUTE,
      dimension: "user",
      value: `${ids.clinicId}:${ids.userId}`,
      limit: { max: REQUEST_PER_USER, windowMs: REQUEST_WINDOW_MS },
    },
    {
      route: REQUEST_ROUTE,
      dimension: "clinic",
      value: ids.clinicId,
      limit: { max: REQUEST_PER_CLINIC, windowMs: REQUEST_WINDOW_MS },
    },
  ];
}

const DOWNLOAD_WINDOW_MS = 60_000;
const DOWNLOAD_PER_USER = 10;
const DOWNLOAD_PER_CLINIC = 100;

const DOWNLOAD_ROUTE = "invoice-pdf-download";

/**
 * بُعدا العدّ لمسار التسليم بالترتيب: المستخدم جوه عيادته الأول (10 في الدقيقة)، وبعده العيادة (100).
 * المسار بيقرا من المخزن وبيفتح ملف، فحدّه أضيق من الحالة والطلب؛ والترتيب ولسببه زي مسار الحالة.
 * بيتعدّ مرة واحدة بعد الـ guard والتحقق من شكل الطلب وقبل أي قراءة، واسم المسار
 * (`invoice-pdf-download`) منفصل عن مساري الحالة والطلب، فالنداء على مسار ما بيتعدّش على التاني.
 *
 * @param ids العيادة والمستخدم الموثوقان
 * @returns البُعدين بالترتيب
 */
export function invoicePdfDownloadLimitRules(ids: {
  readonly clinicId: string;
  readonly userId: string;
}): readonly InvoicePdfLimitRule[] {
  return [
    {
      route: DOWNLOAD_ROUTE,
      dimension: "user",
      value: `${ids.clinicId}:${ids.userId}`,
      limit: { max: DOWNLOAD_PER_USER, windowMs: DOWNLOAD_WINDOW_MS },
    },
    {
      route: DOWNLOAD_ROUTE,
      dimension: "clinic",
      value: ids.clinicId,
      limit: { max: DOWNLOAD_PER_CLINIC, windowMs: DOWNLOAD_WINDOW_MS },
    },
  ];
}

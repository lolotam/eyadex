/**
 * حجم الصفحة الواحدة لكل مسح: لكل مرحلة (الانتهاء ثم المهام) ولكل عيادة.
 *
 * الصفحة صغيرة عشان زناد العيادة الواحدة يفضل محدودًا (P4b-3d بيحدد الميزانية)، ولأن
 * الزيارات اللي بعدها بياخدوا اللي فات: صفحة الانتهاء بتفضّي العشرون الأقدم، ومهمة
 * انتهت بتاخد موعد تنظيف فوري فتظهر في صفحة المهام في نفس الزيارة.
 */
export const PDF_SWEEP_PAGE = 20;

/**
 * زمن التسوية قبل ما صف `deleting` يتدقَّق تاني، بالمللي ثانية: دقيقة واحدة.
 *
 * الكائن اللي لسه موجود بعد `DELETE`، أو مخزن فشل، ما بيترجعش فورًا عشان نداء التحكم
 * اللي فشل ممكن يفضل ممسك الطلب ثلاثين ثانية؛ الصف بياخد موعد قصير بدل ما يزحّم الصفحة.
 */
export const PDF_DELETE_RECONCILE_MS = 60_000;

/**
 * زمن إعادة فحص الصف اللي مفيش دليل إن كاتبه وقف، بالمللي ثانية: ساعة واحدة.
 *
 * الصف ده (`allocated` بعد مهلته، أو `unknown` من غير الختم) مش بيتحذف أبدًا من هنا؛
 * بيتنعَد ليه موعد محدود عشان المسح يرجع له ويحسبه، فالمشرف (P4b-3d) يقدر ينبّه على سنه.
 */
export const PDF_UNPROVEN_RECHECK_MS = 3_600_000;

/** زمنا التنظيف بالمللي ثانية: إعادة فحص الصف غير المثبت، وتسوية صف `deleting`. */
export interface PdfCleanupDelays {
  readonly recheckMs: number;
  readonly reconcileMs: number;
}

/**
 * زمن اختياري: عدد صحيح آمن موجب، أو البديل لو ناقص.
 *
 * @param value الزمن كما اتدى للزائر
 * @param fallback الثابت اللي العقد بيحدده للزمن ده
 * @returns الزمن المُحسم
 * @throws TypeError لو الزمن المعطون مش عدد صحيح آمن موجب
 */
function delayOr(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("invalid_pdf_cleanup_delay");
  return value;
}

/**
 * يحسم زمني التنظيف اللي الزائرين (المسح والفحص المستقل) بيمشوا عليهم: كل زمن ناقص بياخد
 * ثابته من العقد، وكل زمن معطون لازم يكون عدد صحيح آمن موجب. الفحص بيحصل في مصنع الزائر
 * قبل أي قراءة، فزمن غلط ما بيوصلش لنداء مخزن ولا لمعاملة.
 *
 * @param recheckMs زمن إعادة فحص الصف غير المثبت؛ `PDF_UNPROVEN_RECHECK_MS` لو ناقص
 * @param reconcileMs زمن تسوية صف `deleting`؛ `PDF_DELETE_RECONCILE_MS` لو ناقص
 * @returns الزمنان المُحسمان
 * @throws TypeError لو أحد الزمنين المعطوين مش عدد صحيح آمن موجب
 */
export function pdfCleanupDelays(recheckMs?: number, reconcileMs?: number): PdfCleanupDelays {
  return {
    recheckMs: delayOr(recheckMs, PDF_UNPROVEN_RECHECK_MS),
    reconcileMs: delayOr(reconcileMs, PDF_DELETE_RECONCILE_MS),
  };
}

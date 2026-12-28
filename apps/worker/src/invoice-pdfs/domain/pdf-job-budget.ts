/** وقت محجوز للنشر قبل نهاية الميزانية: قفل المصادر والأثر والمهمة ممكن تستنّى على صف السعة. */
export const PDF_PUBLICATION_RESERVE_MS = 5_000;

/** أقل شغل متبقٍ يسمح ببدء الرسم: تحضير وتنفيذ بحدّ 30 ثانية، طابور ثانيتين، تأكيد، تنظيف، والاحتياطي. */
export const PDF_RENDER_ADMISSION_MS = 38_000;

/** أقصى مهلة لجلب شعار واحد: أقصى من حدّ تنفيذ الرسم عشان الجلب البطيء يفشل المحاولة مش يوقف المصيّر. */
export const PDF_LOGO_GET_MAX_MS = 10_000;

/** الفاصل المقترح بين نبضة والتانية طول المحاولة؛ النبضة الواحدة بتحافظ على التأجير وما بتمدّ المهلة. */
export const PDF_HEARTBEAT_INTERVAL_MS = 10_000;

/** سماحية وصول القيمة من القاعدة: `deadlineRemainingMs` اتحسب في SQL قبل ما تصل للعامل. */
const ARRIVAL_ALLOWANCE_MS = 500;

/** ميزانية محاولة واحدة بساعة رتيبة: المتبقي من المهلة، والشغل المسموح بعد احتياطي النشر. */
export interface PdfJobBudget {
  /**
   * @param nowMs قراءة الساعة الرتيبة
   * @returns المتبقي من المهلة بالمللي ثانية بعد سماحية الوصول، بصفر كحد أدنى
   */
  remainingMs(nowMs: number): number;

  /**
   * @param nowMs قراءة الساعة الرتيبة
   * @returns المتبقي بعد خصم احتياطي النشر، بصفر كحد أدنى؛ ده اللي الجلب والرفع بيتحدّوا بيه
   */
  workMs(nowMs: number): number;
}

/**
 * يبني ميزانية محاولة من لحظة دخولها والمتبقي من مهلتها بساعة القاعدة.
 *
 * الحدّ (`entryMs + deadlineRemainingMs − 500`) بيتحسب مرة واحدة وما بيتحرك: لا النبضات ولا ساعة
 * المضيف بتعمل مهلة جديدة، وأي تأخير في الوصول بيقلّل الشغل مش بيزوّده. الكسور بتتقرب للأسفل
 * عشان الوقت المعلن عمره ما يزيد عن الوقت الفعلي.
 *
 * @param entryMs لحظة دخول المحاولة بساعة رتيبة
 * @param deadlineRemainingMs المتبقي من المهلة بالمللي ثانية كما أعادته `claimNext`
 * @returns الميزانية بدالّتيها
 * @throws TypeError لو `entryMs` مش عدد منتهي أو `deadlineRemainingMs` مش عدد صحيح آمن غير سالب
 */
export function pdfJobBudget(entryMs: number, deadlineRemainingMs: number): PdfJobBudget {
  if (typeof entryMs !== "number" || !Number.isFinite(entryMs)) {
    throw new TypeError("invalid_pdf_budget_entry");
  }
  if (!Number.isSafeInteger(deadlineRemainingMs) || deadlineRemainingMs < 0) {
    throw new TypeError("invalid_pdf_budget_deadline");
  }
  const cutoffMs = entryMs + deadlineRemainingMs - ARRIVAL_ALLOWANCE_MS;
  return Object.freeze({
    remainingMs: (nowMs: number): number => Math.max(0, Math.floor(cutoffMs - nowMs)),
    workMs: (nowMs: number): number =>
      Math.max(0, Math.floor(cutoffMs - nowMs - PDF_PUBLICATION_RESERVE_MS)),
  });
}

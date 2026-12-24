/**
 * سياسة جدولة مسار فواتير PDF (ADR-0043 §5): كل الحدود أرقام ثابتة هنا ومش متغيرات بيئة، عشان
 * تتقاس في الاختبارات وتتغير في مكان واحد. أحجام الصفحات مش هنا: `PDF_CLINIC_PAGE_MAX` عند عقد
 * دليل العيادات، و`PDF_SWEEP_PAGE` عند زمن التنظيف.
 */

/** أقصى زمن بالمللي ثانية لزيارة العيادات في اللفّة الواحدة قبل ما الاستطلاع يتنازل عن الدور. */
export const PDF_POLL_BUDGET_MS = 250;

/** أقصى عدد عيادات بتتزور في اللفّة الواحدة، زيادة على الميزانية الزمنية عشان اللفّة ما تطولش. */
export const PDF_POLL_MAX_VISITS = 100;

/** انتظار الاستطلاع لما يلفّ على كل العيادات ولاقيها فاضية، بالمللي ثانية. */
export const PDF_POLL_IDLE_MS = 2_000;

/** انتظار الاستطلاع لما المصيّر الواحد يكون مشغول بمهمة تانية، بالمللي ثانية. */
export const PDF_POLL_BUSY_MS = 250;

/** تنازل الحلقة عن الدور بين لفّتين، بالمللي ثانية: مؤقّت حقيقي بيسيب غيره يشتغل، مش دوران على الفاضي. */
export const PDF_LOOP_YIELD_MS = 10;

/** الفاصل بين مسح أدلة كامل والتاني، بالمللي ثانية. */
export const PDF_EVIDENCE_INTERVAL_MS = 60_000;

/** أقصى زمن لصفحة مسح أو فحص واحدة، بالمللي ثانية. */
export const PDF_EVIDENCE_VISIT_MS = 10_000;

/** الفاصل بين مرّات مسبار الشذوذ، بالمللي ثانية: ربع ساعة. */
export const PDF_PROBE_INTERVAL_MS = 900_000;

/** الفاصل بين مرّات تنقية الأدلة المنتهية، بالمللي ثانية: ساعة. */
export const PDF_PURGE_INTERVAL_MS = 3_600_000;

/** جدول التراجع: التأخير بالمللي ثانية بعد كل فشل متتالٍ؛ فوق السادس بيتكرر الأخير. */
export const PDF_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

/** سقف أي عدد بيتسجَّل: الرقم الأكبر بيتقصّ ومعاه `capped: true`، فالسطر يفضل صغير ومقروء. */
export const PDF_LOG_COUNT_MAX = 9_999_999;

/** أقصى تأخير مستهدف لأول مسح لأثر جديد، بالمللي ثانية: ساعة من إنشائه. */
export const PDF_FIRST_SWEEP_TARGET_MS = 3_600_000;

/** مراحل المسح بالترتيب اللي بيتناوب عليها: الانتهاء أولًا ثم المهام. */
export const PDF_SWEEP_CATEGORIES = ["expiry", "jobs"] as const;

/** مرحلة واحدة من مراحل المسح. */
export type PdfSweepCategory = (typeof PDF_SWEEP_CATEGORIES)[number];

/** قوائم الفحص المستقل بالترتيب اللي بيتناوب عليها: الحذف المتقطع، ثم كل شكل بيتحذف. */
export const PDF_SCAN_CATEGORIES = [
  "deletingDue",
  "stampedUnknowns",
  "orphanUploads",
  "retiredPublications",
  "expiredAllocations",
  "dueUnknowns",
  "markerlessJobs",
] as const;

/** قائمة واحدة من قوائم الفحص المستقل. */
export type PdfScanCategory = (typeof PDF_SCAN_CATEGORIES)[number];

/**
 * تأخير التراجع بعد عدد فشل متتالٍ، من جدول `PDF_RETRY_DELAYS_MS`: الفشل الأول ثانية، والتاني
 * اتنين، لحد الخامس ستّة عشر؛ السادس وفوقه ثلاثين ثانية.
 *
 * @param failures عدد الفشل المتتالٍ: عدد صحيح آمن موجب
 * @returns التأخير بالمللي ثانية
 * @throws RangeError لو العدد مش عدد صحيح آمن موجب
 */
export function pdfBackoffMs(failures: number): number {
  if (!Number.isSafeInteger(failures) || failures < 1) {
    throw new RangeError("pdf_backoff_failures");
  }
  const delay = PDF_RETRY_DELAYS_MS[failures - 1];
  // Past the table its last row repeats: a long outage never spins and never grows without bound.
  return delay ?? PDF_RETRY_DELAYS_MS.at(-1)!;
}

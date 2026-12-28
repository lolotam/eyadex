import type { InvoicePdfModel } from "@eyadex/invoice-pdf";
import type { PreparePdfLogo } from "@eyadex/invoice-pdf/runtime";

/**
 * يرسم نموذج الفاتورة إلى بايتات PDF داخل حدود تشغيل ثابتة؛ التنفيذ عند مالك أدوات التشغيل.
 *
 * يتوقف الحجز عند تعذّر تأكيد التنظيف حتى لو كان خطأ المستند مختلفًا.
 * لا تُستبدل النسخة داخل العامل نفسه، ويتأكد المشرف من انتهاء العامل وأبنائه قبل الاستبدال.
 */
export interface PdfModelRenderer {
  /** حالة دائمة تُقرأ قبل الحجز، مستقلة عن نتيجة آخر مستند. */
  readonly retired: boolean;

  /**
   * يرسم النموذج كما بناه باني النموذج. الشعار اختياري وبيتحضّر كسولًا: المصيّر بينادي
   * `prepareLogo` من بعد ما يحجز السعة، فمفيش جلب من المخزن لشغل مش متقبل، والـ `null` معناه
   * مستند من غير شعار. ملكية الشعار المُرجَع تنتقل للمصيّر ومتصرف فيه مرة واحدة.
   *
   * @param model نموذج الطباعة المبني من لقطة الرسم
   * @param prepareLogo محضّر الشعار الاختياري؛ الاستدعاء ممكن يرمي سبب فشل ثابت
   * @returns بايتات PDF كما أرجعها المصيّر، بلا تعديل
   */
  render(model: InvoicePdfModel, prepareLogo?: PreparePdfLogo): Promise<Uint8Array>;
}

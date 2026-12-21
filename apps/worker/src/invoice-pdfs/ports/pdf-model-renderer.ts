import type { InvoicePdfModel } from "@eyadex/invoice-pdf";

/**
 * يرسم نموذج الفاتورة إلى بايتات PDF داخل حدود تشغيل ثابتة؛ التنفيذ عند مالك أدوات التشغيل.
 *
 * إجابة `pdf_renderer_unavailable` تعني إن النسخة نفسها بقت غير صالحة: المالك لازم يرمي التنفيذ
 * ده وينشئ واحد جديد، مش يعيد المحاولة على نفس النسخة.
 */
export interface PdfModelRenderer {
  /**
   * يرسم النموذج كما بناه باني النموذج، بلا أي تحضير لشعار.
   * @param model نموذج الطباعة المبني من لقطة الرسم
   * @returns بايتات PDF كما أرجعها المصيّر، بلا تعديل
   */
  render(model: InvoicePdfModel): Promise<Uint8Array>;
}

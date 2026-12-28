import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";

import type { BillingActor } from "../domain/billing-actor.ts";

/**
 * نتيجة طلب واحد: حالة الجيل الحالي بس، من غير شغل ولا مفتاح ولا توقيت (ADR-0044 §5). نفس شكل
 * `invoicePdfStatusSchema` بالظبط: `status` وكلمة واحدة جواها.
 */
export interface InvoicePdfSubmission {
  readonly status: InvoicePdfStatus["status"];
}

/** طلب تجهيز الـ PDF الحالي لفاتورة: قصد واحد لكل مفتاح، والشغل الحالي بيتعاد استخدامه. */
export interface InvoicePdfRequest {
  /**
   * معاملة عيادة قصيرة واحدة؛ بترجع الحالة الحالية للجيل، أو بترمي `ApiError` بأول سبب رفض.
   *
   * @param actor الفاعل زي ما الـ guard حلّه
   * @param invoiceId الفاتورة (معرّف صغير موحّد)
   * @param idempotencyKey مفتاح القصد من العميل، بعد التحقق من شكله
   * @returns الحالة
   */
  submit(
    actor: BillingActor,
    invoiceId: string,
    idempotencyKey: string,
  ): Promise<InvoicePdfSubmission>;
}

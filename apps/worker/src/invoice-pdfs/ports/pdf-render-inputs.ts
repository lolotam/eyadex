import type { Invoice } from "@eyadex/contracts/finance";
import type { InvoicePdfHeader } from "@eyadex/invoice-pdf";

/** لقطة الرسم: الفاتورة بسطورها الحية المرتبة، ورأس العيادة، واسم عرض المراجع، ومفتاح اللوجو. */
export interface PdfRenderSnapshot {
  readonly invoice: Invoice;
  readonly header: InvoicePdfHeader;
  readonly patientName: string;
  readonly logoKey: string | null;
}

/** جاهز للرسم، أو `stale` لو هوية المهمة ما بقتش مطابقة للصفوف المقروءة. */
export type PdfRenderInputsAnswer =
  { readonly kind: "ready"; readonly snapshot: PdfRenderSnapshot } | { readonly kind: "stale" };

/** قارئ مدخلات الرسم داخل سياق العيادة؛ التنفيذ عند مالك جداول الفواتير والعيادة. */
export interface PdfRenderInputs {
  /**
   * يقرأ لقطة الرسم في معاملة عيادة واحدة وبجملة واحدة، بدون قفل صفوف.
   * @param clinicId العيادة
   * @param invoiceId الفاتورة
   * @param invoiceVersion إصدار الفاتورة الذي استأجرت عليه المهمة
   * @param renderRevision هوية الرسم التي حملتها المهمة
   * @returns اللقطة، أو `stale` لو الإصدار أو أي مراجعة عرض اتغيّرت — حارس قبل الرسم فقط
   * @throws TypeError لو هوية الرسم مش بالشكل اللي بيشترطه الـ CHECK؛ دايماً كـ rejected promise
   */
  read(
    clinicId: string,
    invoiceId: string,
    invoiceVersion: number,
    renderRevision: string,
  ): Promise<PdfRenderInputsAnswer>;
}

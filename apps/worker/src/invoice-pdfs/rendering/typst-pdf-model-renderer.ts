import type { InvoicePdfModel } from "@eyadex/invoice-pdf";
import {
  TypstInvoicePdfRenderer,
  type PreparePdfLogo,
  type TypstPdfRuntimePaths,
} from "@eyadex/invoice-pdf/runtime";

import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";
import { pdfRenderFailure } from "./pdf-render-failure.ts";

/**
 * محوّل يرسم نموذج الفاتورة بأدوات Typst المشتركة خلف منفذ الرسم.
 *
 * المسارات وحدّ التنفيذ وسائط مُنشئ لا متغيرات بيئة، فملكيتها عند جذر التكوين في P4b-3؛
 * والمحوّل لا يقرأ أي إعداد من البيئة ولا يجلب شعارًا بنفسه: محضّر الشعار اختياري وبيتمرّر
 * للمصيّر كما هو، واللي بيناديه بعد الحجز هو المصيّر.
 */
export class TypstPdfModelRenderer implements PdfModelRenderer {
  private readonly renderer: TypstInvoicePdfRenderer;

  /** حالة النسخة الحالية، حتى لو احتفظ المستند بخطأ الحجم عند فشل التنظيف. */
  get retired(): boolean {
    return this.renderer.retired;
  }

  /**
   * @param paths مسارات نشر موثوقة ومطلقة لأدوات الرسم
   * @param executionMs حدّ التنفيذ بالميلي ثانية؛ يرفضه المصيّر إن خرج عن السقف
   */
  constructor(paths: TypstPdfRuntimePaths, executionMs: number) {
    this.renderer = new TypstInvoicePdfRenderer(paths, { executionMs });
  }

  /**
   * @param model نموذج الطباعة المبني من لقطة الرسم
   * @param prepareLogo محضّر الشعار الاختياري؛ بيناديه المصيّر بعد الحجز وبيتصرف في نتيجته مرة واحدة
   * @returns بايتات PDF كما أرجعها المصيّر، بلا تعديل
   */
  async render(model: InvoicePdfModel, prepareLogo?: PreparePdfLogo): Promise<Uint8Array> {
    try {
      return await this.renderer.render(model, prepareLogo);
    } catch (error) {
      pdfRenderFailure(error);
    }
  }
}

import type { IdGenerator } from "@eyadex/ids";

import type { Clock } from "../../tenancy/index.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import type { InvoicePdfObjects } from "./invoice-pdf-objects.ts";

/**
 * بيئة تشغيل مسار التسليم الخاص (ADR-0044 §5): مراجعة الراسم الموثوقة اللي اتحفظت وقت التشغيل،
 * ومخزن الكائنات المشفّرة. التشغيل بيبنيها في `composeInvoicePdfs` (`app-invoice-pdfs.ts`) مع مساري
 * الحالة والطلب من مصدر واحد، والاختبار ممكن يديها لوحدها؛ من غيرها المسار عاطل و`GET .../pdf`
 * بيفضل على الرسم المتزامن القديم.
 */
export interface InvoicePdfDownloadRuntime {
  /** مراجعة النشر الموثوقة؛ بتتقرا من جديد في كل مرحلة، ومابتيجيش من العميل أبدًا. */
  readonly rendererRevision: string;
  readonly objects: InvoicePdfObjects;
  /** ساعة بديلة (الاختبارات)؛ غير كده ساعة النظام. */
  readonly clock?: Clock;
  /** مولّد معرّفات بديل (الاختبارات)؛ غير كده UUID v7 على ساعة النظام. */
  readonly ids?: IdGenerator;
}

/** ملف PDF واحد جاهز للتسليم، والمقعد اللي محجوز لحد ما الرد يخلص. */
export interface OpenedInvoicePdf {
  /** الـ PDF الصريح مرة واحدة؛ محدش ياخد نسخة منه. */
  readonly pdf: Buffer;
  /** `Content-Disposition` المبني من رقم الفاتورة المقفولة. */
  readonly disposition: string;
  /**
   * بيفك المقعد لما الرد يخلص (`finish` أو `close`) أو الإرسال يفشل؛ بيتنادي مرة واحدة، وعمره ما
   * قبل ما التنظيف والشغل المتعلق بالقاعدة يخلصوا.
   */
  release(): void;
}

/**
 * تسليم PDF الفاتورة الحالي لعضو يقدر يشوف الفاتورة، من السجل والمخزن المشفّر ومش من الرسم
 * المتزامن؛ لكل مسار `GET /v1/invoices/:id/pdf` لما يكون مفعّل (ADR-0044).
 */
export interface InvoicePdfDownload {
  /**
   * بيفوّض، ويقرأ الحالة، ويجيب الملف ويتحقق منه، ويعيد الفحص تحت القفل ويسجل `invoice.pdf_opened`.
   * أي رفض `ApiError` بكوده، ومافيش معاه بايتات ولا تفاصيل.
   *
   * @param actor الفاعل زي ما الـ guard حلّه
   * @param id الفاتورة
   * @param signal إلغاء الطلب (انقطاع الاتصال) والإيقاف
   * @returns الملف وطريقة إرساله، و`release()` للمقعد
   * @throws `ApiError` بأول سبب رفض
   */
  open(actor: BillingActor, id: string, signal: AbortSignal): Promise<OpenedInvoicePdf>;
}

import type { Readable } from "node:stream";

/** واحد كائن مشفّر اتقرا من المخزن: تدفق قابل للإلغاء وطوله المخزّن. */
export interface InvoicePdfObject {
  /** تدفق النص المشفّر؛ ملكيته تنتقل للقارئ، وهو المسؤول عن إغلاقه. */
  readonly source: Readable;
  /** طول الكائن المشفّر بالبايت زي ما المخزن نفسه بيقول. */
  readonly storedLength: number;
}

/** مخزن كائنات الـ PDF المشفّرة زي ما القارئ بيشوفه: قراءة واحدة للمفتاح، من غير كتابة ولا حذف. */
export interface InvoicePdfObjects {
  /**
   * بيقرأ كائن PDF مشفّر مرة واحدة وبيوقف القراءة عند الإلغاء.
   * @param key مفتاح التخزين المتحقق منه
   * @param signal إشارة إلغاء الطلب والقراءة
   * @returns الكائن المشفّر وطوله المخزّن
   */
  get(key: string, signal: AbortSignal): Promise<InvoicePdfObject>;
}

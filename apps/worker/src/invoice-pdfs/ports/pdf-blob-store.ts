import type { Readable } from "node:stream";

/** مخزن خاص بآثار الـ PDF؛ بادئة `invoice-pdfs` بس، ومفيش listing ولا حذف مرفقات. */
export interface PdfBlobStore {
  /**
   * يرفع أثر PDF مشفّر تحت بادئة `invoice-pdfs` بوسم `eyadex-kind=invoice-pdf`.
   * الكتابة مشروطة بغياب المفتاح. التعارض أو النتيجة غير المؤكدة لا يسمحان بإعادة الرفع لنفس المفتاح.
   *
   * @param key مفتاح محاولة الرفع
   * @param file الملف المشفّر بطول معلوم
   * @param signal إيقاف الطلب
   * @returns بعد جواب المخزن
   */
  put(
    key: string,
    file: { readonly storedLength: number; ciphertext(): Readable },
    signal: AbortSignal,
  ): Promise<void>;

  /**
   * يمسح مفتاح أثر؛ الغياب نجاح.
   *
   * @param key مفتاح محاولة الرفع
   * @returns بعد جواب المخزن
   */
  delete(key: string): Promise<void>;

  /**
   * يفحص مفتاحًا واحدًا من غير listing.
   *
   * @param key مفتاح محاولة الرفع
   * @returns وجود الملف؛ عطل المخزن يرمي
   */
  exists(key: string): Promise<boolean>;
}

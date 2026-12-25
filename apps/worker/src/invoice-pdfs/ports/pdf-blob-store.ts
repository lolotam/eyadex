import type { Readable } from "node:stream";

/**
 * مخزن خاص بآثار الـ PDF؛ بادئة `invoice-pdfs` بس، ومفيش listing ولا حذف مرفقات.
 *
 * في كل عملية: إشارة النداء هي الحدّ الزمني الوحيد للرفع، وإجهاضها بيرجع سببها كما هو من غير
 * تصنيف؛ `NoSuchBucket` إعداد غلط (`pdf_store_misconfigured`) في كل عملية وما بتتقراش أبدًا
 * كغياب كائن.
 */
export interface PdfBlobStore {
  /**
   * يرفع أثر PDF مشفّر تحت بادئة `invoice-pdfs` بوسم `eyadex-kind=invoice-pdf`.
   * الكتابة مشروطة بغياب المفتاح ومتبعتش مرة تانية أبدًا. التعارض أو النتيجة غير المؤكدة لا
   * يسمحان بإعادة الرفع لنفس المفتاح. النداء ما بيرجعش غير بعد ما سلسلة الشفرات تتقفل، فالملف
   * المشفّر يتصرف فيه بعد النداء بس.
   *
   * @param key مفتاح محاولة الرفع
   * @param file الملف المشفّر بطول معلوم
   * @param signal إيقاف الطلب؛ هو المهلة الوحيدة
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
   * @param signal إيقاف الطلب
   * @returns بعد جواب المخزن
   */
  delete(key: string, signal: AbortSignal): Promise<void>;

  /**
   * يفحص مفتاحًا واحدًا من غير listing. جواب `HEAD` ما بيجيبش جسم، فالغياب ما بيتصدَّقش إلا بعد
   * ما المخزن نفسه يرد: مخزن ناقص إعداد غلط مش غياب كائن.
   *
   * @param key مفتاح محاولة الرفع
   * @param signal إيقاف الطلب
   * @returns `true` لو الملف موجود، و`false` بعد ما المخزن يؤكد الغياب؛ عطل المخزن يرمي
   * @throws PdfCauseError بفشل المخزن أو بإعداد غلط (`pdf_store_misconfigured`)
   */
  exists(key: string, signal: AbortSignal): Promise<boolean>;
}

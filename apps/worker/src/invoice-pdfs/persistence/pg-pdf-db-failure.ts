import { pdfDbFailure } from "../domain/pdf-artifact.ts";

/**
 * يلفّ حول نداء محوّل PostgreSQL كله — الجسم وإعادة القراءة — عشان أي خطأ يخرج من القاعدة
 * يحمل رمزًا ثابتًا (`pdf_db_unavailable`) والأصل في `cause`، من غير تفاصيل اتصال في السجل.
 *
 * الغلف على حدود الطبقة مش جوه كل دالة: خطأ اترفع في معاملة تانية (إعادة القراءة بعد إخفاق،
 * أو إقرار `COMMIT` ضايع) خارج من نفس الباب. خطأ مصنّف و`TypeError` و`RangeError` بيرجعوا
 * كما هما (`pdfDbFailure`).
 *
 * @param work نداء المحوّل
 * @returns نتيجة النداء
 * @throws `PdfCauseError` بـ `pdf_db_unavailable` لأي خطأ مش مصنّف ولا خلل برمجة
 */
export async function withPdfDbFailure<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw pdfDbFailure(error);
  }
}

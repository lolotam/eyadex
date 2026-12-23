/**
 * مصدر الشعار للقراءة فقط، منفصل عن `PdfBlobStore`: `GET` هو الفعل الوحيد اللي بيوصل السلك،
 * ومفيش listing ولا كتابة ولا وصول للمرفقات الطبية.
 *
 * `signal` هو إشارة توقف المحاولة و`timeoutMs` سقف المصدر نفسه، عشان الجلب البطيء يبقى فشل
 * مخزن، وتوقف المحاولة يحتفظ بسببها.
 */
export interface PdfLogoSource {
  /**
   * يجلب بايتات شعار واحد من مفتاح canonical تابع للعيادة المؤجَّرة.
   *
   * @param clinicId العيادة المؤجَّرة؛ العيادة في المفتاح لازم تكون هي
   * @param logoKey مفتاح الشعار `clinic/<clinicId>/logo/<uuid>`
   * @param signal إشارة توقف المحاولة؛ إجهاضها بيرجع سببها كما هو
   * @param timeoutMs سقف الجلب بالمللي ثانية؛ تجاوزه فشل مخزن
   * @returns بايتات الشعار، بحدّ أقصى ميجا بايت واحد
   * @throws PdfCauseError بمفتاح غير صالح (`pdf_invalid_model`) أو بفشل المخزن
   * @throws TypeError لو `timeoutMs` مش عدد صحيح آمن موجب
   */
  get(clinicId: string, logoKey: string, signal: AbortSignal, timeoutMs: number): Promise<Buffer>;
}

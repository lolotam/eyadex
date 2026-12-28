/** عدّاد طلبات PDF الفاتورة على مستوى العيادة (P5): بيتفقّد بس والمسار مفعّل. */
export interface InvoicePdfRateLimit {
  /**
   * بيعدّ طلب واحد بعد الـ guard والتحقق من شكل الطلب وقبل أي قراءة من قاعدة البيانات. كل طلب
   * بيتعدّ والمكرر كمان، والطلب المرفوض عمره ما بيشوف حالة مستند.
   *
   * @param ids العيادة والمستخدم الموثوقان من الجلسة
   * @returns `null` لو مسموح، أو عدد ثواني الانتظار
   */
  charge(ids: { readonly clinicId: string; readonly userId: string }): Promise<number | null>;
}

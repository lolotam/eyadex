/** إجابة الأهلية: مؤهلة، أو غير مؤهلة لأي سبب (مش موجودة، موقوفة، منتهية، أو مالية مقفولة). */
export type PdfClinicEligibilityAnswer = "eligible" | "ineligible";

/**
 * قارئ أهلية العيادة داخل نطاق العيادة؛ التنفيذ عند مالك جدولي `clinics` و`clinic_features`.
 *
 * بيتقرأ قبل أي عمود قابل للطباعة، وبجملة واحدة من غير قفل، وبيطبّق نفس القاعدة اللي النشر
 * بيطبّقها بعده تحت قفل العيادة.
 */
export interface PdfClinicEligibility {
  /**
   * يقرأ حالة العيادة واشتراكها وماليتها في جملة واحدة ويقرر أهليتها.
   *
   * @param clinicId العيادة مالكة المهمة
   * @returns `eligible` أو `ineligible`؛ عيادة الدور ما يقدرش يشوفها بيردّ `ineligible` مش خطأ
   */
  eligible(clinicId: string): Promise<PdfClinicEligibilityAnswer>;
}

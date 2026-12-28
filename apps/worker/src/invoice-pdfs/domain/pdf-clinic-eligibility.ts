/**
 * حقائق العيادة الثلاث اللي الأهلية بتتقر منها: حالتها، اشتراكها الساري، ووحدة المالية.
 *
 * هي نفسها اللي `pdfPublishDecision` بيقراها تحت قفل العيادة؛ القرار هنا بيستخدم قبل أي قراءة
 * لبيانات قابلة للطباعة، والنشر بيكرر نفس الفحص بعده، فتغيير بين القراءتين بيتلقط قبل النشر.
 */
export interface PdfClinicEligibility {
  readonly status: string;
  readonly subscriptionActive: boolean;
  readonly financeEnabled: boolean;
}

/**
 * يقرر أهلية عيادة لتوليد PDF من حقائقها فقط، من غير أي وصول لقاعدة البيانات.
 *
 * عيادة `null` (مش موجودة أو مش مرئية تحت RLS)، أو موقوفة، أو انتهى اشتراكها، أو المالية
 * مقفولة عندها: مش مؤهلة. الترتيب مش مهم هنا لأن النتيجة واحدة لأي سبب: `cancelled` عبر مسار
 * الفشل الموجود، اللي بيفرّغ خانة العيادة والسعة من غير هجرة.
 *
 * @param clinic حقائق العيادة كما قُرئت، أو `null` لو الصف مش موجود
 * @returns `true` فقط لو العيادة مش موقوفة واشتراكها ساري وماليتها مفعّلة
 */
export function pdfClinicEligible(clinic: PdfClinicEligibility | null): boolean {
  return (
    clinic !== null &&
    clinic.status !== "suspended" &&
    clinic.subscriptionActive &&
    clinic.financeEnabled
  );
}

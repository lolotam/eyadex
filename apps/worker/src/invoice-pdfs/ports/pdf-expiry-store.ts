import type { PdfExpiryDecision } from "../domain/pdf-cleanup-decision.ts";

/**
 * مرشّح انتهاء واحد كما قرأته صفحة الانتهاء: المهمة ومحاولة الرفع والأثر.
 *
 * `uploadId` هو اللي الصفحة قرأته، لكن `expire` بيقرأ الأثر نفسه وبياخد منه `upload_id`
 * بتاعه؛ مرشّح بيقول محاولة تانية بيجاوب `gone` من غير ما يقرر على صفها.
 */
export interface PdfExpiryCandidate {
  readonly jobId: string;
  readonly uploadId: string;
  readonly artifactId: string;
}

/**
 * عقد مسح انتهاء آثار PDF داخل نطاق العيادة. كل طريقة بتعمل شغلها جوه `withTenant` كـ
 * `eyadex_app`، فصف عيادة تانية مش بيتقرا ولا بيتكتب.
 */
export interface PdfExpiryStore {
  /**
   * يقرأ صفحة واحدة من الآثار المستحقة للانتهاء: `ready`، و`expires_at` ما عداش بساعة
   * القاعدة، ومهمتها `ready` — الأقدم انتهاءً ثم بالمعرّف — بحد أقصى `limit`.
   *
   * المهمة بتتقرا لأن القبول بيتفوّق على المهمة `ready` اللي أثرها عدى، فمهمة نهائية
   * مالكة أثر `ready` شكل عادي: مرحلة المهام بتقاعده، ومرحلة الانتهاء ما بتعدّهوش.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns المرشّحين بترتيب القراءة؛ ما بيرجعش مفتاح تخزين ولا وقت
   */
  dueArtifacts(clinicId: string, limit: number): Promise<readonly PdfExpiryCandidate[]>;

  /**
   * ينتهي أثر واحد في معاملة واحدة بترتيب الأقفال مهمة، محاولة رفع، أثر (`FOR UPDATE` عادي،
   * فمسح تاني بيستنّى هنا وبعدين بيقرا اللي الأول تركه). الحقائق بتتقرا تاني بعد الأقفال
   * بساعة القاعدة ويُطبَّق عليها `pdfExpiryDecision`.
   *
   * `expire` بيكتب المهمة `status='expired'` مع `ready_until` فاضي و`cleanup_due_at` على ساعة
   * القاعدة، والأثر `state='expired'`، فبيفضّي مفتاح التوليد الفريد. `gone` والشذوذ ما
   * بيكتبوش حاجة. ما بينادي مخزن أبدًا.
   *
   * @param clinicId معرّف العيادة
   * @param candidate المرشّح كما أعادته `dueArtifacts`
   * @returns قرار الانتهاء
   */
  expire(clinicId: string, candidate: PdfExpiryCandidate): Promise<PdfExpiryDecision>;
}

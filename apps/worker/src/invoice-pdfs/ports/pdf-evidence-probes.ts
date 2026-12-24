/**
 * نظرة العيادة على الدليل غير المثبت، للمشرف (P4b-3d) بس: عدد وأقدم سن، من غير أي معرّف.
 * بتتقرا للسجل والتنبيه، وما بتقرر أي كتابة.
 */
export interface PdfEvidenceOverview {
  /** صفوف العيادة اللي إجابة `unproven` بتحتفظ بيها، على أي مهمة، مستحقة أو لا. */
  readonly unproven: number;
  /** أقدم `created_at` بين الصفوف دي كـ `Date`، أو `null` لو مفيش صف متنعَد. */
  readonly oldestUnprovenAt: Date | null;
}

/** مسبار شذوذ العيادة: عددين لأشكال الكود ده ما بيكتبهاش أبدًا. */
export interface PdfEvidenceProbe {
  /** مهام `ready` ما وراهاش أي أثر `ready`. */
  readonly readyJobWithoutArtifact: number;
  /** محاولات الرفع اللي `pdfUploadCleanupDecision` بتسيبها `inconsistent`، على أي مهمة. */
  readonly inconsistentUploads: number;
}

/**
 * عقد مسبارات أدلة PDF داخل نطاق العيادة: قراءة بس، ومفيش حاجة بتتكتب من هنا.
 *
 * المحاولة الحية بتتحسب زي ما القاعدة بتحسبها: المهمة `running` عند محاولة الصف وسياجه.
 * مفيش عدد بيغطي مفتاح التخزين: CHECK في `0077` بيجبر مفتاح كل صف يكون مفتاح معرّفاته،
 * والبروتوكول بيقارن المفتاح المحسوب بمفتاح الصف قبل أي حاجة توصل المخزن.
 *
 * كل طريقة بتعمل شغلها جوه `withTenant` كـ `eyadex_app` في جملة واحدة، وبتلمس عيادة واحدة.
 */
export interface PdfEvidenceProbeStore {
  /**
   * يعدّ صفوف العيادة اللي إجابة `unproven` بتحتفظ بيها: محاولة `allocated` من غير الختم عدت
   * مهلة رفعها، ومحاولة `unknown` من غير الختم، الاتنين مش محاولة حية، على أي مهمة، مستحقة
   * أو لا؛ وبيقرا أقدم `created_at` بينهم كنص القاعدة، متحوّل لـ `Date` على الحدود.
   *
   * @param clinicId معرّف العيادة
   * @returns العدد وأقدم سن، أو `null` للسن لو مفيش صف
   */
  overview(clinicId: string): Promise<PdfEvidenceOverview>;

  /**
   * يعدّ مهام `ready` اللي ما وراهاش أثر `ready`، والأشكال اللي القاعدة بتسيبها `inconsistent`
   * على أي مهمة، مستحقة أو لا: محاولة `allocated` مختمة؛ محاولة `unknown` مختمة وراها أثر
   * `ready`؛ محاولة `uploaded` مش حية مختمة بأثر من أي حالة أو من غير الختم؛ ومحاولة
   * `published` من غير الختم، أو من غير أثر، أو وراها أثر `deleting` أو `deleted`.
   *
   * @param clinicId معرّف العيادة
   * @returns العددان
   */
  probe(clinicId: string): Promise<PdfEvidenceProbe>;
}

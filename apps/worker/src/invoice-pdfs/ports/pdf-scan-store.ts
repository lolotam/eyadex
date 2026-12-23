/**
 * عقد الفحص المستقل لأدلة مهام PDF داخل نطاق العيادة (ADR-0042): ست قوائم لمحاولات الرفع
 * اللي مفيش موعد مهمة بيوصّلها، وإصلاح واحد لمهمة نهائية فقدت موعدها.
 *
 * الزائر الأول (المسح) بيوصّل للصف من خلال موعد مهمة نهائية مستحق. محاولات المهمة اللي مش
 * نهائية — ومنهم حذف متقطع — ما بيوصلهاش من هناك، ولا مهمة نهائية موعدها فاضي وهي لسه
 * مالكة دليل. الفحص المستقل بيبدأ من هنا.
 *
 * كل قائمة بتسمّي الصفوف اللي القاعدة `pdfUploadCleanupDecision` بتمرّر عليها بس، في الحالة
 * اللي بتسردها، عشان الصف يسيب القائمة بعد زيارة واحدة: الحذف بينقله `deleting`، وإعادة الفحص
 * بتحرّك موعده، وفشل المخزن بيعيد جدولته، والتسوية بتكتب الموعد أو بتمسحه. الأشكال اللي
 * القاعدة بتسيبها مش بتتسرد، عشان صفحة مليانة بيها ما بتقدر تحرّك حاجة؛ الـ `inconsistent`
 * منها بيتنعَد بالمسبارات (`PdfEvidenceProbeStore`).
 *
 * كل طريقة بتعمل شغلها جوه `withTenant` كـ `eyadex_app` في جملة واحدة من غير أي قفل،
 * وبتقرأ معرّفات بس: لا مفتاح تخزين ولا وقت ولا صف عيادة تانية. صفحة القوائم الست
 * الأقدم موعدًا (`cleanup_due_at` والفاضي آخرًا) ثم بالمعرّف، فصفحة مليانة ما بتخبّي صف
 * ورا صف أحدث.
 */
export interface PdfScanStore {
  /**
   * يقرأ صفحة محاولات `deleting` المستحقة (`cleanup_due_at` فاضي أو ما عداش بساعة القاعدة)
   * على مهمة مش نهائية؛ الخطوة المقفولة بتجاوبها `resume`.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المحاولات بترتيب القراءة
   */
  deletingDue(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ صفحة محاولات `unknown` المختمة (`writer_stopped_at`) اللي وراها مفيش أثر `ready`،
   * على مهمة مش نهائية، مستحقة أو لا؛ الخطوة بتجاوبها `delete`. القاعدة بترفض تحذف المحاولة
   * اللي وراها أثر `ready`، فدي مش من الصفحة.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المحاولات بترتيب القراءة
   */
  stampedUnknowns(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ صفحة محاولات `uploaded` المختمة من غير أي أثر ومن غير محاولة حية، على مهمة مش
   * نهائية؛ الخطوة بتجاوبها `delete`.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المحاولات بترتيب القراءة
   */
  orphanUploads(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ صفحة محاولات `published` المختمة وراها أثر `expired`، على مهمة مش نهائية؛
   * الخطوة بتجاوبها `delete` ومعاه الأثر لـ `deleting`.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المحاولات بترتيب القراءة
   */
  retiredPublications(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ صفحة محاولات `allocated` من غير الختم اللي عدت مهلة رفعها (`upload_deadline_at`)
   * وهي مستحقة ومن غير محاولة حية، على مهمة مش نهائية؛ الخطوة بتجاوبها `unproven`. الصف
   * ده ما بيتحذف أبدًا من هنا: بيتنعَد ليه موعد إعادة فحص محدود.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المحاولات بترتيب القراءة
   */
  expiredAllocations(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ صفحة محاولات `unknown` من غير الختم المستحقة ومن غير محاولة حية، على مهمة مش
   * نهائية؛ الخطوة بتجاوبها `unproven`.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المحاولات بترتيب القراءة
   */
  dueUnknowns(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ صفحة المهام النهائية (`failed` و`cancelled` و`superseded` و`expired`) اللي موعد
   * تنظيفها فاضي وهي مالكة محاولة واحدة على الأقل مش `deleted`، بالمعرّف التصاعدي.
   *
   * `settleJob` بيجاوب `gone` لمهمة موعدها فاضي، فالفحص بيصلّح الموعد الأول
   * (`restoreMarker`) وبعدين بياخد زيارة المهمة.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المهام بترتيب القراءة
   */
  markerlessJobs(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يرجّع موعدًا مستحقًا لمهمة نهائية فقدت موعدها وهي لسه مالكة دليل: جملة `UPDATE` واحدة
   * شرطها كله في `WHERE` (العيادة، المعرّف، حالة نهائية، موعد فاضي، ومحاولة مش `deleted`)،
   * وبتكتب `cleanup_due_at` على ساعة القاعدة. ما بتاخد قفل غير الصف اللي بتكتبه، وما
   * بتلمس `invoice_pdf_capacity`: المهمة النهائية ما بتغيّر سعة.
   *
   * `gone` مش خطأ: مفيش حاجة اتقرر تحت قفل، وممكن يكون فحص تاني رجّع الموعد الأول.
   *
   * @param clinicId معرّف العيادة
   * @param jobId معرّف المهمة
   * @returns `restored` لو كتبت الصف، و`gone` لو مفيش صف طبّق الشرط
   */
  restoreMarker(clinicId: string, jobId: string): Promise<"restored" | "gone">;
}

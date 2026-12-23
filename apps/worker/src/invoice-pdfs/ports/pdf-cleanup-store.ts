import type { PdfCleanupLeaveReason } from "../domain/pdf-cleanup-decision.ts";
import type { PdfCleanupDelays } from "../domain/pdf-cleanup-delays.ts";

// معرَّف جنب الدالة اللي بتحاسب صحته، فثوابت الزمن والنوع وقاعدته في وحدة نطاق واحدة؛ واللي
// بيستوردوه من وسط التنظيف لسه بيقرأوه من البورت ده.
export type { PdfCleanupDelays };

/**
 * إجابة الخطوة المقفولة لمحاولة رفع واحدة. `deleting` بتحمل هوية المهمة ومفتاح التخزين
 * من صف المحاولة نفسه؛ `began` true بس لما النداء ده هو اللي حرّك الصف، فالاستئناف
 * (`resume`) بيرجعها false ومن غير أي كتابة.
 */
export type PdfUploadAdvance =
  | {
      readonly kind: "deleting";
      readonly jobId: string;
      readonly storageKey: string;
      readonly began: boolean;
    }
  | { readonly kind: "unproven" }
  | { readonly kind: "left"; readonly reason: PdfCleanupLeaveReason };

/**
 * إجابة تسوية موعد مهمة نهائية. `uploads` عدّ كل محاولات المهمة و`deleted` منها اللي
 * حالتها `deleted`. `unchanged` معناها إن الموعد المخزّن هو نفسه اللي القاعدة حسبته،
 * فما اتحركش ولا ساعة الاحتفاظ اتنشّطت.
 */
export type PdfJobSettle =
  | {
      readonly kind: "settled";
      readonly marker: "cleared" | "moved" | "unchanged";
      readonly uploads: number;
      readonly deleted: number;
    }
  | { readonly kind: "gone" };

/**
 * عقد تنظيف أدلة مهام PDF داخل نطاق العيادة. كل طريقة بتعمل شغلها جوه `withTenant` كـ
 * `eyadex_app`، وبترتيب الأقفال مهمة ثم محاولة الرفع ثم الأثر، وبترجع صفر صفوف مش خطأ
 * لصف مش مرئي تحت نطاق العيادة.
 */
export interface PdfCleanupStore {
  /**
   * يقرأ صفحة واحدة من المهام النهائية (`failed` و`cancelled` و`superseded` و`expired`)
   * اللي موعد تنظيفها ما عداش — الأقدم ثم بالمعرّف — بحد أقصى `limit`.
   *
   * @param clinicId معرّف العيادة
   * @param limit حجم الصفحة
   * @returns معرّفات المهام بترتيب القراءة
   */
  dueJobs(clinicId: string, limit: number): Promise<readonly string[]>;

  /**
   * يقرأ معرّفات كل محاولة رفع للمهمة بترتيب المحاولة. مفيش محاولات، أو مفيش مهمة كده،
   * بيرجع قائمة فاضية.
   *
   * @param clinicId معرّف العيادة
   * @param jobId معرّف المهمة
   * @returns معرّفات المحاولات بترتيب المحاولة
   */
  jobUploads(clinicId: string, jobId: string): Promise<readonly string[]>;

  /**
   * الخطوة المقفولة لمحاولة رفع واحدة: معاملة واحدة بتقفل المهمة (بعد ما تعرّف `job_id`
   * من صف المحاولة)، ثم المحاولة، ثم الأثر اللي بيرجع لها، وتقرأ الحقائق تاني بساعة
   * القاعدة بعد الأقفال، وتطبّق `pdfUploadCleanupDecision`، وتكتب انتقال واحد على الأكثر.
   *
   * `delete` بينقل المحاولة لـ `deleting` بموعد التسوية، ومعاه أثرها الـ `expired`.
   * `retire_and_delete` بيعمل نفس الشكل بعد ما ينقل أثره من `ready` لـ `expired` ثم
   * `deleting`. `resume` وكل `leave` ما بيكتبوش. `unproven` بيكتب موعد إعادة الفحص بس.
   * صف مش موجود تحت نطاق العيادة بيجاوب `left` بـ `missing`. كل انتقال شرطه في `WHERE`،
   * والكتابة اللي هترجع صفر صفوف ما بتتبعتش.
   *
   * @param clinicId معرّف العيادة
   * @param uploadId معرّف محاولة الرفع
   * @param delays زمنا إعادة الفحص والتسوية
   * @returns إجابة الخطوة
   */
  advanceUpload(
    clinicId: string,
    uploadId: string,
    delays: PdfCleanupDelays,
  ): Promise<PdfUploadAdvance>;

  /**
   * ينهي حذفًا بدأ: محاولة لسه `deleting` بتتحول `deleted`، والأثر اللي بيرجع لها و`deleting`
   * بيتحول `deleted` في نفس المعاملة؛ القاعدة بتختم `deleted_at`. أي حاجة تانية `gone`.
   *
   * @param clinicId معرّف العيادة
   * @param uploadId معرّف محاولة الرفع
   * @returns `applied` أو `gone`
   */
  finishDeletion(clinicId: string, uploadId: string): Promise<"applied" | "gone">;

  /**
   * يعيد جدولة حذف: محاولة لسه `deleting` بتاخد `cleanup_due_at` على ساعة القاعدة زائد
   * `reconcileMs`. أي حاجة تانية `gone` ومن غير كتابة.
   *
   * @param clinicId معرّف العيادة
   * @param uploadId معرّف محاولة الرفع
   * @param reconcileMs زمن التسوية بالمللي ثانية
   * @returns `applied` أو `gone`
   */
  rescheduleDeletion(
    clinicId: string,
    uploadId: string,
    reconcileMs: number,
  ): Promise<"applied" | "gone">;

  /**
   * يضبط موعد مهمة نهائية وفق `pdfJobMarkerDueAt`: معاملة واحدة بتقفل المهمة وتقرأ
   * موعدها ومحاولاته بعيّنة واحدة من ساعة القاعدة. مهمة ناقصة، أو مش نهائية، أو موعدها
   * لسه في المستقبل، بتجاوب `gone`.
   *
   * الموعد بيشاور على أقرب وقت ممكن زيارة تانية تغيّر فيه حاجة: `cleanup_due_at` لمحاولة،
   * أو مهلة رفع محاولة `allocated` من غيره، أو الساعة نفسها لو الوقت ده فات. الدليل اللي
   * الخطوة ما بتعرفش غير تسيبه `inconsistent` هو الاستثناء: مفيش زيارة بتغيّره، فالموعد
   * بياخد زمن إعادة فحص واحد قدام الساعة عشانه.
   *
   * الموعد بيتكتب بس لو اختلف عن المخزّن: `cleared` لما الإجابة فاضية والموعد كان مخزّن،
   * و`moved` لما الإجابة وقت مختلف، و`unchanged` لما ما احتاجش حاجة. بكده مهمة اتحسمت
   * ما بتحدّثش ساعة الاحتفاظ بتاعتها.
   *
   * @param clinicId معرّف العيادة
   * @param jobId معرّف المهمة
   * @returns إجابة التسوية
   */
  settleJob(clinicId: string, jobId: string): Promise<PdfJobSettle>;
}

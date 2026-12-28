import type { PdfFailureCode } from "../domain/pdf-job-failure.ts";

/** سياج محاولة PDF الكامل: العيادة والمهمة والمحاولة والعدّاد ورمز التأجير. */
export interface PdfJobFence {
  readonly clinicId: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly fence: bigint;
  readonly leaseToken: string;
}

/** مهمة PDF مؤجرة مع هوية الفاتورة ومراجعة التوليد وموعدي التأجير والمهلة والمتبقي منها بساعة القاعدة. */
export interface LeasedPdfJob extends PdfJobFence {
  readonly invoiceId: string;
  readonly invoiceVersion: number;
  readonly renderRevision: string;
  readonly leaseUntil: Date;
  readonly deadlineAt: Date;
  /**
   * المتبقي من المهلة بالمللي ثانية، محسوب في SQL في نفس `RETURNING` اللي كتب التأجير وبعده،
   * بصفر كحد أدنى. ده اللي الميزانية الزمنية بتشتغل بيه؛ الـ `Date` فوق دليل بس.
   */
  readonly deadlineRemainingMs: number;
}

/** نتيجة الالتقاط: مهمة مؤجرة أو لا توجد مهمة مستحقة. */
export type PdfClaim = { kind: "claimed"; job: LeasedPdfJob } | { kind: "empty" };

/** نتيجة الكتابة المسيّجة: طُبّقت، أو نجحت المحاولة نفسها، أو ضاع التأجير. */
export type PdfFenceAnswer = { kind: "applied" | "own_success" | "lost_lease" };

/** عقد مخزن مهام PDF المؤجرة داخل نطاق العيادة. */
export interface PdfJobStore {
  /**
   * يلتقط أقدم مهمة PDF مستحقة للعيادة ويعيد تأجيرها المسيّج.
   *
   * @param clinicId معرّف العيادة مالكة المهمة
   * @returns المهمة المؤجرة، أو إجابة فارغة عند غياب مهمة مستحقة
   */
  claimNext(clinicId: string): Promise<PdfClaim>;

  /**
   * يمدّد تأجير محاولة PDF ما دام السياج الكامل والمهلة ما زالا صالحين.
   *
   * @param fence سياج المحاولة الكامل
   * @returns نتيجة التمديد أو حالة التأجير بعد إعادة القراءة
   */
  heartbeat(fence: PdfJobFence): Promise<PdfFenceAnswer>;

  /**
   * يسجّل فشلًا عامًا لمحاولة PDF بشرط تطابق السياج الكامل.
   *
   * لما النتيجة نهائية (`failed` أو `cancelled`) الكتابة بتفضّي خانة العيادة وبتستنّى على صف
   * السعة العالمي؛ التأجير والمهلة الملتقطان تحت القفل بيتقارنوا بالساعة بعد الكتابة (#206).
   * تأجير فات في الانتظار ده بيرجّع المعاملة كلها، فالمهمة تفضل `running` لاستعادة انتهاء
   * التأجير، والرد بيجي من إعادة القراءة الموجودة (`lost_lease`). كتابة `retry_wait` بتحتفظ
   * بالخانة وما بتستنّى على صف السعة، فالمقارنة دي ما بتتعملش لها.
   *
   * @param fence سياج المحاولة الكامل
   * @param code رمز الفشل العام من الكتالوج
   * @returns نتيجة التسجيل أو حالة التأجير بعد إعادة القراءة
   */
  recordFailure(fence: PdfJobFence, code: PdfFailureCode): Promise<PdfFenceAnswer>;

  /**
   * يُقاعد مهمة PDF حيّة يملكها النداء لما مدخلاتها تبقى قديمة: `running → superseded` بسياج
   * زائد واحد، ومن غير إعادة محاولة ومن غير ما يخترع حالة أو رمز فشل.
   *
   * الكتابة بتتشترط بالسياج الكامل الحي بعد قفل صف المهمة، فنداء قديم ما يقدرش يُقاعد محاولة
   * أحدث. أدلة الرفع والأثر ما بتتلمش. القبول بيكتب نفس الصف لما يُقاعد شغل قديم، فـ
   * `own_success` معناها إن المهمة اتقاعدت بالشكل ده، مش إن النداء ده هو اللي تقاعدها.
   *
   * الكتابة بتفضّي خانة العيادة وبتستنّى على صف السعة العالمي؛ التأجير والمهلة الملتقطان تحت
   * القفل بيتقارنوا بالساعة بعدها (#206). تأجير فات في الانتظار بيرجّع المعاملة كلها، فالمهمة
   * تفضل `running` لاستعادة انتهاء التأجير، والرد بيجي من إعادة القراءة الموجودة.
   *
   * @param fence سياج المحاولة الكامل
   * @returns `applied`، أو `own_success` لو المهمة `superseded` بالفعل بنفس المحاولة وسياج زائد
   *   واحد، أو `lost_lease` في أي حالة تانية
   */
  supersede(fence: PdfJobFence): Promise<PdfFenceAnswer>;
}

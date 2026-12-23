import type { FieldCipher } from "@eyadex/secrets";

import type { PdfPublishRefusal } from "../domain/pdf-publish-check.ts";
import type { PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfFenceAnswer, PdfJobFence, LeasedPdfJob } from "./pdf-job-store.ts";

/**
 * سياج محاولة الرفع: العيادة والمهمة ورقم المحاولة وعدّاد السياج.
 *
 * `leaseToken` مش جزء منه: كتابات الأدلة (`markUploaded` و`markUnsent` و`markUnknown`) وحارس
 * `invoice_pdf_upload_attempts` بيطابقوا رقم المحاولة وعدّاد السياج بس، وبتفضل تنجح حتى بعد ما
 * المهمة تتقاعد والتأجير يتشال، لأن دليل الكاتب لازم يتحط مهما كان حال المهمة. التخصيص نفسه
 * (`allocateUpload`) محتاج السياج الكامل `PdfJobFence`، لأنه بيفتح نافذة رفع جديدة.
 */
export type PdfUploadFence = Pick<PdfJobFence, "clinicId" | "jobId" | "attempt" | "fence">;

/** هوية التأجير اللي النشر المسيّج بيتطلبها: العيادة والمهمة وهوية الفاتورة والسياج الكامل. */
export type PdfPublishJob = Pick<
  LeasedPdfJob,
  | "clinicId"
  | "jobId"
  | "invoiceId"
  | "invoiceVersion"
  | "renderRevision"
  | "attempt"
  | "fence"
  | "leaseToken"
>;

/**
 * المصادر زي ما اترسمت عليهم: المراجع والفرع من اللقطة، وبادئة الـ renderer الموثوقة من تركيب
 * العامل. النشر بيقارنهم بالقاعدة نفسها ومش بياخد فكرة النداء عن القيم الحالية.
 */
export interface PdfPublishSources {
  readonly patientId: string;
  readonly branchId: string;
  readonly rendererRevision: string;
}

/** الحالات اللي المحاولة فيها لسه صالحة: تخصيص يتعاد، أو رفع خلص، أو منشور. */
export type ReusablePdfUploadState = Extract<
  PdfUploadState,
  "allocated" | "uploaded" | "published"
>;

/** بيانات المحاولة المحفوظة. مفتاح الكتابة متاح فقط عند إنشاء محاولة جديدة. */
export interface PdfUploadAllocation {
  readonly uploadId: string;
  readonly uploadDeadlineAt: Date;
  /** المتبقي من نافذة الرفع بالمللي ثانية بساعة القاعدة بعد قفل المهمة، بصفر كحد أدنى. */
  readonly uploadRemainingMs: number;
  readonly state: ReusablePdfUploadState;
}

/**
 * إجابة التخصيص.
 *
 * `applied` وحدها تسمح برفع واحد. `own_success` تأكيد للحالة المحفوظة من غير مفتاح كتابة،
 * حتى لو الحالة `allocated` لأن طلب الرفع الأول ممكن يكون لسه شغّال. لو النتيجة مش مؤكدة،
 * ممنوع تكرار الرفع بنفس المفتاح. `lost_lease` معناها إن المحاولة غير صالحة.
 */
export type PdfUploadAllocationAnswer =
  | ({
      readonly kind: "applied";
      readonly storageKey: string;
      readonly state: "allocated";
    } & PdfUploadAllocation)
  | ({ readonly kind: "own_success" } & PdfUploadAllocation)
  | { readonly kind: "lost_lease" };

/** ما بيتسجّل مع الأثر المنشور: طول النص الصريح، ومفتاح التشفير اللي الملف اتختم بيه. */
export interface PdfPublication {
  readonly cipher: FieldCipher;
  readonly plainLength: number;
}

/** إجابة النشر: إجابة السياج، أو رفض بسبب واحد ومن غير أي كتابة. */
export type PdfPublishAnswer =
  | PdfFenceAnswer
  | {
      readonly kind: "refused";
      readonly reason: PdfPublishRefusal;
    };

/** عقد دفتر محاولات رفع الـ PDF داخل نطاق العيادة. */
export interface PdfArtifactLedger {
  /**
   * يخصّص محاولة رفع واحدة لمهمة PDF شغّالة، أو يجاوب من الصف الموجود لنفس المحاولة.
   *
   * التخصيص ما بيعيدش تسليح محاولة: `upload_deadline_at` مش ضمن الأعمدة اللي `eyadex_app`
   * يقدر يعدّلها، فالمحاولة اللي نافذتها قفلت أو حالتها `unknown` بترجّع `lost_lease`.
   * الإدراج وإعادة استخدام صف `allocated` حي بيتشترطوا بالسياج الكامل مع رمز التأجير؛ صف
   * `uploaded` أو `published` بيتأكد برقم المحاولة والسياج بس، لأن رمز التأجير بيتشال لما
   * المهمة تقف عن الشغل.
   *
   * @param fence سياج المحاولة الكامل
   * @returns التخصيص مع نوع الإجابة، أو `lost_lease` من غير أي بيانات
   */
  allocateUpload(fence: PdfJobFence): Promise<PdfUploadAllocationAnswer>;

  /**
   * يسجّل إن الرفع خلص: `allocated → uploaded` بشرط تطابق السياج والحالة، وبيختم
   * `writer_stopped_at` لأن الـ PUT الواحد اللي اتأكد منه خلص فعلًا.
   *
   * @param fence سياج المحاولة
   * @param uploadId معرّف محاولة الرفع
   * @returns `applied`، أو `own_success` بس لصف `uploaded` بنفس المحاولة والسياج و`writer_stopped_at`
   *   مختم، أو `lost_lease` في أي حالة تانية — ومنها صف `uploaded` من غير الختم
   */
  markUploaded(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer>;

  /**
   * يسجّل إن التخصيص اتوقف قبل ما أي طلب `PUT` يتبعت: `allocated → unknown` بشرط تطابق السياج
   * والحالة، وبيختم `writer_stopped_at` و`cleanup_due_at` مع بعض.
   *
   * @param fence سياج المحاولة
   * @param uploadId معرّف محاولة الرفع
   * @returns `applied`، أو `own_success` لو الصف `unknown` بنفس المحاولة والسياج و`writer_stopped_at`
   *   مختم، أو `lost_lease` في أي حالة تانية — ومنها صف `unknown` كتبته `markUnknown`
   */
  markUnsent(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer>;

  /**
   * يسجّل إن الرفع مينفعش يتأكد: `allocated → unknown` بشرط تطابق السياج والحالة، من غير
   * `writer_stopped_at` لأن نتيجة `PUT` مش واضحة مش بتثبت حاجة، وبيحط `cleanup_due_at`.
   *
   * @param fence سياج المحاولة
   * @param uploadId معرّف محاولة الرفع
   * @returns `applied`، أو `own_success` بس لصف `unknown` بنفس المحاولة والسياج و`writer_stopped_at`
   *   فاضي، أو `lost_lease` في أي حالة تانية — ومنها صف `unknown` ختمه `markUnsent`
   */
  markUnknown(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer>;

  /**
   * ينشر أثر PDF بعد ما يتحقق: العيادة لسه مؤهلة، المهمة من نفس الـ renderer، وكل المصادر لسه
   * زي ما اترسمت. الأثر `ready`، والمحاولة `published`، والمهمة `ready`.
   *
   * المعاملة واحدة بالترتيب ده: قفل المصادر `FOR SHARE` بترتيب القبول (المراجع، الفاتورة، الفرع،
   * العيادة)، قفل صف المهمة والتأكد من الملكية الكاملة، قفل صف المحاولة — يعني كل قفل ممكن يستنّى
   * الأول — وبعدها قراءة الحقائق واتخاذ القرار، عشان أي قيمة أو ساعة تتحسب قبل انتظار قفل تبقى
   * من وقت سبق التغيير. الملكية بتتقر قبل أي حقيقة تتقرأ، فمهمة مش مملوكة `lost_lease` مهما كانت
   * المصادر. القرار بيرفض (`refused` بدون أي كتابة) أو بيكمّل: إدراج الأثر، تحويل المحاولة لـ
   * `published`، وتحويل المهمة لـ `ready` مع `ready_until` = `expires_at` بتاع الأثر وتفريغ أعمدة
   * التأجير. القفل بيوقف التغيير مش الوقت، فالتأجير والمهلة بيتقارنوا بالساعة تلات مرات على
   * مواعيدهم اللي اتقرت تحت قفل المهمة: بعد القفل، بعد قفل المحاولة، وبعد الكتابة الأخيرة (اللي
   * ممكن تستنّى على صف السعة العالمي وهي بتفضّي أعمدة التأجير)؛ تأجير فات في أي انتظار بيرد
   * `lost_lease`. الاشتراك بيتقارن بالساعة بعدها وتعدّي `expires_at` في الانتظار ده بيرجّع المعاملة
   * كلها والرد `refused` بـ `ineligible` — والتأجير قبله عمدًا، فتأجير فات بيرد `lost_lease` حتى لو
   * الاشتراك فات كمان.
   *
   * أي إخفاق بيرجّع المعاملة كلها، والرد بيتبني من إعادة قراءة في معاملة جديدة: خطوة رجعت صفر
   * صفوف، مهمة مش مملوكة أو تأجير فات، أو قرار بالرفض.
   * إعادة القراءة كمان بتتبع الخطأ اللي بيترفع بعد ما جسم المعاملة يكمّل — قفل الجلسة، الـ
   * `COMMIT`، أو إقرار ضايع بيوصل من الـ driver كـ `Error` عادي مش `DatabaseError`: النشر ظاهر
   * يبقى `own_success`، غير كده نفس الخطأ بيرجع، عمره ما بيتحول لـ `lost_lease` أو رفض. أي خطأ
   * تاني اترفع جوه الجسم أو قبله (زي مهلة البدء تحت ضغط الـ pool) مش ممكن يخفي commit — الـ
   * wrapper بيكتب الـ `COMMIT` بعد رجوع الجسم — فبيترمي على طول بنفس الـobject من غير معاملة
   * تانية.
   *
   * طول النص الصريح بيتحقق منه قبل ما أي معاملة تفتح، فالخروج عن الحدود `RangeError` مش
   * `lost_lease`.
   *
   * @param job هوية التأجير الكاملة
   * @param uploadId معرّف محاولة الرفع
   * @param publication طول النص الصريح ومفتاح التشفير اللي الملف اتختم بيه
   * @param sources المراجع والفرع زي ما اترسموا وبادئة الـ renderer الموثوقة
   * @returns `applied`، أو `own_success` لو الأثر منشور قبل كده بنفس الهوية ونفس السياج ونفس
   *   الحمولة، أو `refused` بسبب واحد، أو `lost_lease` في أي حالة تانية
   */
  publish(
    job: PdfPublishJob,
    uploadId: string,
    publication: PdfPublication,
    sources: PdfPublishSources,
  ): Promise<PdfPublishAnswer>;
}

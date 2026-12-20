import type { FieldCipher } from "@eyadex/secrets";

import type { PdfUploadState } from "../domain/pdf-publication.ts";
import type { PdfFenceAnswer, PdfJobFence } from "./pdf-job-store.ts";

/**
 * سياج محاولة الرفع: العيادة والمهمة ورقم المحاولة وعدّاد السياج.
 *
 * `leaseToken` مش جزء منه: حراسة `invoice_pdf_upload_attempts` — الحارس والكتابات المشروطة —
 * بتطابق رقم المحاولة وعدّاد السياج بس، فالنوع ده بيقول بالظبط إيه اللي بيتطابق.
 */
export type PdfUploadFence = Pick<PdfJobFence, "clinicId" | "jobId" | "attempt" | "fence">;

/** الحالات اللي المحاولة فيها لسه صالحة: تخصيص يتعاد، أو رفع خلص، أو منشور. */
export type ReusablePdfUploadState = Extract<
  PdfUploadState,
  "allocated" | "uploaded" | "published"
>;

/** بيانات المحاولة المحفوظة. مفتاح الكتابة متاح فقط عند إنشاء محاولة جديدة. */
export interface PdfUploadAllocation {
  readonly uploadId: string;
  readonly uploadDeadlineAt: Date;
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

/** عقد دفتر محاولات رفع الـ PDF داخل نطاق العيادة. */
export interface PdfArtifactLedger {
  /**
   * يخصّص محاولة رفع واحدة لمهمة PDF شغّالة، أو يجاوب من الصف الموجود لنفس المحاولة.
   *
   * التخصيص ما بيعيدش تسليح محاولة: `upload_deadline_at` مش ضمن الأعمدة اللي `eyadex_app`
   * يقدر يعدّلها، فالمحاولة اللي نافذتها قفلت أو حالتها `unknown` بترجّع `lost_lease`.
   *
   * @param fence سياج المحاولة
   * @returns التخصيص مع نوع الإجابة، أو `lost_lease` من غير أي بيانات
   */
  allocateUpload(fence: PdfUploadFence): Promise<PdfUploadAllocationAnswer>;

  /**
   * يسجّل إن الرفع خلص: `allocated → uploaded` بشرط تطابق السياج والحالة.
   *
   * @param fence سياج المحاولة
   * @param uploadId معرّف محاولة الرفع
   * @returns `applied`، أو `own_success` لو الحالة المسجّلة هي نفس الحالة المطلوبة بنفس السياج،
   *   أو `lost_lease` في أي حالة تانية
   */
  markUploaded(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer>;

  /**
   * يسجّل إن الرفع مينفعش يتأكد: `allocated → unknown` بشرط تطابق السياج والحالة.
   *
   * @param fence سياج المحاولة
   * @param uploadId معرّف محاولة الرفع
   * @returns `applied`، أو `own_success` لو الحالة المسجّلة هي نفس الحالة المطلوبة بنفس السياج،
   *   أو `lost_lease` في أي حالة تانية
   */
  markUnknown(fence: PdfUploadFence, uploadId: string): Promise<PdfFenceAnswer>;

  /**
   * ينشر أثر PDF: مهمة `running` بمحاولة `uploaded` بتطلع `ready`، والأثر بيتسجّل `ready`.
   *
   * المعاملة واحدة وبالترتيب ده: قفل صف المهمة، قفل صف المحاولة، إدراج الأثر، تحويل المحاولة
   * لـ `published`، وتحويل المهمة لـ `ready` مع `ready_until` = `expires_at` بتاع الأثر وتفريغ
   * أعمدة التأجير. أي خطوة ما ترجّعش صف بترجّع المعاملة كلها، والرد بيتبني من إعادة قراءة في
   * معاملة جديدة.
   *
   * طول النص الصريح بيتحقق منه قبل ما أي معاملة تفتح، فالخروج عن الحدود `RangeError` مش
   * `lost_lease`.
   *
   * @param fence سياج المحاولة
   * @param uploadId معرّف محاولة الرفع
   * @param publication طول النص الصريح ومفتاح التشفير اللي الملف اتختم بيه
   * @returns `applied`، أو `own_success` لو الأثر منشور قبل كده بنفس السياج ونفس المحاولة ونفس
   *   الحمولة، أو `lost_lease` في أي حالة تانية
   */
  publish(
    fence: PdfUploadFence,
    uploadId: string,
    publication: PdfPublication,
  ): Promise<PdfFenceAnswer>;
}

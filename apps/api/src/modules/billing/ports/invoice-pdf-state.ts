import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import type { Tx } from "@eyadex/db";

/** الجيل الحالي من فاتورة PDF: هويته الأربعة كلها موثوقة من السيرفر، ولا جزء منها ييجي من العميل. */
export interface PdfGeneration {
  readonly clinicId: string;
  readonly invoiceId: string;
  readonly version: number;
  /** `pdfRevision(renderer, { clinic, branch, patient })` */
  readonly revision: string;
}

/** دليل جاهزية شغل `ready` حي، ومحسوب كله في قاعدة البيانات بساعتها هي. */
export interface PdfReadyEvidence {
  /** شغل واحد بالظبط للـ job، وحالته `ready`. */
  readonly artifactReady: boolean;
  /** صف الرفع (العيادة، الـ job، `upload_id`) موجود وحالته `published`. */
  readonly uploadPublished: boolean;
  /** `upload.attempt = job.attempt`. */
  readonly attemptMatches: boolean;
  /** `upload.fence = job.fence`، متقارن في SQL كرقم دقيق. */
  readonly fenceMatches: boolean;
  /** `upload.writer_stopped_at IS NOT NULL`. */
  readonly writerStopped: boolean;
  /** `storage_key = 'clinic/<clinic>/invoice-pdfs/<job>/<upload>'`. */
  readonly keyDeterministic: boolean;
  /** `artifact.cipher_key_version > 0`. */
  readonly keyVersionPositive: boolean;
  /** `artifact.byte_length` بين 1 و5,242,880. */
  readonly byteLengthInRange: boolean;
  /** `artifact.expires_at = job.ready_until`. */
  readonly expiryMirrored: boolean;
  /** `artifact.expires_at > clock_timestamp()`. */
  readonly expiryFuture: boolean;
  /** `clinic_slot` و`lease_token` و`lease_until` و`deadline_at` و`next_attempt_at` كلهم NULL. */
  readonly jobQuiescent: boolean;
}

/** الحقيقة بتاعة جيل واحد في السجل، محسوبة في قاعدة البيانات بساعتها هي (ADR-0044 §7). */
export interface PdfStateFacts {
  /** الصف الحي للجيل بالظبط (مجموعة 0077)، أو `null`. */
  readonly live: {
    readonly jobId: string;
    readonly status: "queued" | "running" | "retry_wait" | "ready";
  } | null;
  /**
   * أحدث صف مش حي للجيل بالظبط (`created_at DESC, id DESC`)، أو `null`. الـ `ready` هنا معناه عدى
   * موعده.
   */
  readonly terminal: {
    readonly jobId: string;
    readonly status: "failed" | "cancelled" | "superseded" | "expired" | "ready";
  } | null;
  /** دليل جاهزية شغل `ready` حي؛ و`null` لأي صف تاني. */
  readonly evidence: PdfReadyEvidence | null;
}

/**
 * الحزمة المنشورة لشغل `ready` واحد: الشغل والأثر ومحاولة الرفع ومفتاح التخزين وطول الـ PDF الصريح
 * وموعد انتهائه. كل قيمة جاية من نفس صف السجل اللي حكم بالأعلام الأحد عشر، ومفيش جزء منها جاي من
 * العميل؛ و`fence` نص عشري و`expiresAt` نص UTC بدقة الميكروثانية، فمفيش رقم كبير ولا تاريخ بيدور
 * على JavaScript.
 */
export type PdfBundle = Readonly<{
  jobId: string;
  attempt: number;
  fence: string;
  uploadId: string;
  artifactId: string;
  storageKey: string;
  cipherKeyVersion: number;
  byteLength: number;
  expiresAt: string;
}>;

/** الجيل وحزمته ومالكه: اللي القرار الأول بيمسكه، وكل قراءة بعده بتتقارن بيه بالظبط (ADR-0044 §6). */
export type PdfCandidate = PdfGeneration &
  PdfBundle &
  Readonly<{
    patientId: string;
    branchId: string;
    number: string;
    status: string;
  }>;

/** حالة الجيل للـ use case بتاع التسليم: قراءة الحزمة، وقفلها، والتحقق إنها لسه حية. */
export interface InvoicePdfDownloadState extends InvoicePdfStateReader {
  /**
   * بيقرأ الحالة والحزمة في جملة واحدة من غير قفل: نفس اختيار وقائمة `read` بالظبط، والحزمة بترجع
   * لشغل `ready` حي بدليل كامل بس، من الشغل المختار نفسه، وإلا `null`.
   *
   * @param tx معاملة العيادة
   * @param generation الجيل المطلوب
   * @returns حقول الحالة، والحزمة أو `null`
   */
  readBundle(
    tx: Tx,
    generation: PdfGeneration,
  ): Promise<{ readonly facts: PdfStateFacts; readonly bundle: PdfBundle | null }>;

  /**
   * بيقفل صفوف الحزمة الأصلية بالترتيب (`FOR SHARE`): الشغل، ثم محاولة الرفع، ثم الأثر، كل واحد في
   * جملة لوحده ومعرّفاته بالظبط. الحالة والوقت مابيتحكمش هنا؛ أول صف ناقص بيوقف القفل وبرجّع `false`.
   *
   * @param tx معاملة العيادة
   * @param candidate المرشّح الأصلي اللي القرار الأول احتفظ بيه
   * @returns صح لو التلاتة اتقفلوا، و`false` لو أي صف فيهم مش موجود
   */
  lockBundle(tx: Tx, candidate: PdfCandidate): Promise<boolean>;

  /**
   * بيقرأ الشغل والأثر المقفولين بمعرّفاتهم بالظبط، ويتأكد إن موعديهم الاتنين بيساووا موعد المرشّح
   * الأصلي ولسه في المستقبل بساعة قاعدة البيانات؛ مابيقارنش بتاريخ JavaScript.
   *
   * @param tx معاملة العيادة
   * @param candidate المرشّح الأصلي
   * @returns صح لو الحزمة لسه حية وموعدها في المستقبل
   */
  stillLive(tx: Tx, candidate: PdfCandidate): Promise<boolean>;
}

/** قراءة حالة جيل واحد من سجل مهام الـ PDF. */
export interface InvoicePdfStateReader {
  /**
   * بيقرأ الحالة في جملة واحدة من غير أي قفل صف، وكل شرط وربط مفتاح بالعيادة الموثوقة، والوقت
   * بيتقارن في SQL ومش بتاريخ JavaScript.
   *
   * @param tx معاملة العيادة الحالية
   * @param generation الجيل المطلوب
   * @returns الصف الحي الأول، وإلا أحدث صف مش حي، والشغل بيفضل حتى لو صف من عياله ناقص
   */
  read(tx: Tx, generation: PdfGeneration): Promise<PdfStateFacts>;
}

/** نتيجة قرار الحالة: كلمة للعميل، أو `invalid_ready` وده بيرفض مش بيترد. */
export type InvoicePdfOutcome = InvoicePdfStatus | { readonly status: "invalid_ready" };

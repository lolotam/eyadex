import type { FieldRef } from "@eyadex/secrets";

/** أقصى طول للـ PDF الصريح بالبايت: خمسة ميغابايت، زي حدّ الكاتب في `pdf-artifact.ts`. */
export const PDF_MAX_PLAIN_BYTES = 5_242_880;

/** أول خمس بايتات من أي ملف PDF، بالظبط. */
const PDF_PREFIX = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

/** الشكل الوحيد المقبول لمعرّف جاي من دفتر الأدلة: 36 حرفًا بأرقام وحروف `a`–`f` صغيرة. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The frozen stored format of `packages/secrets/src/sealed-file-records.ts`: an eight-byte magic, then
// records of a four-byte length and one envelope of at most 90,000 bytes, each carrying at most 65,536
// plaintext bytes, then one final record. The package does not export these numbers, so they live here.
const MAGIC_BYTES = 8;
const PLAIN_CHUNK_BYTES = 65_536;
const RECORD_OVERHEAD_BYTES = 4;
const MAX_RECORD_BYTES = 90_000;

/**
 * بيبني مفتاح التخزين الحتمي لمحاولة رفع واحدة، بنفس تهجئة الكاتب في `pdf-artifact.ts`.
 *
 * المعرّفات لازم تكون canonical ومفحوصة قبل النداء؛ القارئ بيقارن الناتج بالمفتاح المخزّن بالمطابقة
 * التامة، فأي فرق في المسار بيرفض قبل أي قراءة من المخزن.
 *
 * @param clinicId معرّف العيادة
 * @param jobId معرّف مهمة PDF
 * @param uploadId معرّف محاولة الرفع
 * @returns المفتاح `clinic/<clinicId>/invoice-pdfs/<jobId>/<uploadId>`
 */
export function invoicePdfStorageKey(clinicId: string, jobId: string, uploadId: string): string {
  return `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
}

/**
 * بيبني مكان ختم أثر المحاولة (ADR-0040): المهمة ومحاولة الرفع بس.
 *
 * المكان جزء من البيانات المصدَّقة، فأثر عيادة أو مهمة أو محاولة تانية ما يفتحش مكانه. معرّف الأثر
 * مالوش نصيب فيه لأنه بيتولّد بعد الرفع، فالكاتب ما بيعرفوش وقت أول بايت.
 *
 * @param jobId معرّف مهمة PDF
 * @param uploadId معرّف محاولة الرفع
 * @returns المرجع الثابت لأثر هذه المحاولة
 */
export function invoicePdfSealRef(jobId: string, uploadId: string): FieldRef {
  return Object.freeze({
    table: "invoice_pdf_upload_attempts",
    column: "content",
    rowId: `${jobId}/${uploadId}`,
  });
}

/**
 * بيقبل معرّف واحد بالشكل اللي القاعدة بتخزّنه (`uuid::text`): 36 حرفًا بأرقام وحروف `a`–`f` صغيرة.
 *
 * من غير تهذيب ولا تحويل لحروف صغيرة ولا فك ترميز URL ولا تسوية مسار، عشان معرّف معدَّل ما يوصلش
 * للمخزن ولا لمكان الختم.
 *
 * @param value القيمة كما وصلت
 * @returns `true` لو القيمة معرّف بالشكل المسموح بالظبط
 */
export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_UUID.test(value);
}

/**
 * بيقبل إصدار الختم المسجّل في دفتر الأدلة: عدد صحيح آمن أكبر من صفر.
 *
 * @param value الإصدار كما وصل
 * @returns `true` لو الإصدار صالح
 */
export function isPdfCipherKeyVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * بيقبل طول الـ PDF الصريح: عدد صحيح آمن من بايت واحد لحد `PDF_MAX_PLAIN_BYTES`.
 *
 * @param value الطول كما وصل
 * @returns `true` لو الطول صالح
 */
export function isPdfByteLength(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= PDF_MAX_PLAIN_BYTES
  );
}

/**
 * بيحسب أقصى طول ممكن للكائن المشفّر اللي بيقبل طول صريح معيّن، عشان يبقى للـ spool سقف قبل ما يبدأ.
 *
 * السجل الأخير اللي بيثبّت الطول والهاش إجباري، فبيتحسب مع كل كائن.
 *
 * @param byteLength طول الـ PDF الصريح بالبايت، بعد ما اتقبل بـ `isPdfByteLength`
 * @returns أكبر عدد بايتات ممكن للكائن المشفّر
 */
export function maxStoredLength(byteLength: number): number {
  const records = Math.ceil(byteLength / PLAIN_CHUNK_BYTES) + 1;
  return MAGIC_BYTES + records * (RECORD_OVERHEAD_BYTES + MAX_RECORD_BYTES);
}

/**
 * بيقبل الطول المخزّن اللي المخزن نفسه بيقوله: عدد صحيح آمن موجب ومش أكبر من السقف.
 *
 * السقف شامل. الطول ده بس هو اللي بيقيد الـ spool؛ طول الـ PDF الصريح عمره ما يقوم مقامه، وما حد
 * بيستنتجه من القراءة.
 *
 * @param value الطول كما وصل من المخزن
 * @param maxStored السقف المحسوب بـ `maxStoredLength`
 * @returns `true` لو الطول داخل الحد
 */
export function isStoredLengthWithin(value: unknown, maxStored: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maxStored
  );
}

/**
 * بيفحص إن الظرف اتختم بإصدار معيّن، من بادئته `f1.<version>.` بالعلامة العشرية القياسية.
 *
 * النقطة اللي بعد الإصدار جزء من البادئة، فالإصدار 1 ما بيطابقش الظرف اللي إصداره 10.
 *
 * @param envelope الظرف كما اتقرا من السجل
 * @param keyVersion إصدار الختم المطلوب، بعد ما اتقبل بـ `isPdfCipherKeyVersion`
 * @returns `true` لو الظرف يبدأ ببادئة الإصدار ده
 */
export function hasSealingVersion(envelope: unknown, keyVersion: number): boolean {
  return typeof envelope === "string" && envelope.startsWith(`f1.${keyVersion}.`);
}

/**
 * بيفحص أول خمس بايتات من الملف الصريح: `%PDF-` بالظبط، وإلا رفض.
 *
 * ده القاعدة الوحيدة للمحتوى؛ مفيش parser ولا فحص تاني للملف.
 *
 * @param bytes الملف الصريح
 * @returns `true` لو الملف بيبدأ بـ `%PDF-`
 */
export function hasPdfPrefix(bytes: Uint8Array): boolean {
  if (bytes.length < PDF_PREFIX.length) return false;
  return PDF_PREFIX.every((byte, index) => bytes[index] === byte);
}

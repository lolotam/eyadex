/** أقصى حجم لشعار واحد: ميجا بايت واحد، زي ما الـ API بيقبل عند الرفع. */
export const PDF_LOGO_MAX_BYTES = 1_048_576;

/** نوعا الصورة الوحيدان المسموحان للشعار. */
export type PdfLogoType = "image/png" | "image/jpeg";

/** مقطع UUID نصي صغير بالشكل اللي `uuid::text` بيطلّعه في القاعدة. */
const UUID_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** مفتاح الشعار الوحيد المسموح: عيادة، ثم `logo`، ثم معرّف واحد؛ بلا `..` ولا مقاطع زايدة. */
const LOGO_KEY = new RegExp(`^clinic/(${UUID_SEGMENT})/logo/${UUID_SEGMENT}$`);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;

/**
 * يفحص مفتاح الشعار ضد العيادة المؤجَّرة، من غير أي اتصال بالمخزن.
 *
 * المفتاح لازم يكون `clinic/<uuid العيادة>/logo/<uuid>` بالظبط بحروف صغيرة: العيادة في المفتاح
 * هي العيادة المؤجَّرة، ومفيش مقاطع تانية ولا `..` ولا مسارات المرفقات. الفحص قبل أي طلب،
 * عشان مفتاح من لقطة قديمة ما يوجّهش العامل لمكان تاني.
 *
 * @param clinicId معرّف العيادة المؤجَّرة
 * @param logoKey مفتاح الشعار كما قرأته لقطة الرسم
 * @returns `true` لو المفتاح بهذا الشكل وينتمي لنفس العيادة
 */
export function isPdfLogoKey(clinicId: string, logoKey: string): boolean {
  const match = LOGO_KEY.exec(logoKey);
  return match !== null && match[1] === clinicId;
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) return false;
  return signature.every((byte, index) => bytes[index] === byte);
}

/**
 * يقرأ نوع الصورة من أول بايتاتها، مش من اسم الملف ولا من ترويسة العميل.
 *
 * @param bytes بايتات الشعار كما وصلت
 * @returns `image/png` أو `image/jpeg`، أو `null` لو البايتات مش واحدة منهم
 */
export function pdfLogoType(bytes: Uint8Array): PdfLogoType | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return "image/png";
  if (startsWith(bytes, JPEG_SIGNATURE)) return "image/jpeg";
  return null;
}

/**
 * يقبل بايتات شعار فقط لوها توقيع PNG أو JPEG وحجمها من 1 بايت حتى ميجا بايت واحد.
 *
 * @param bytes بايتات الشعار كما وصلت
 * @returns `true` لو الحجم والتوقيع مقبولين
 */
export function isPdfLogoBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength > 0 && bytes.byteLength <= PDF_LOGO_MAX_BYTES && pdfLogoType(bytes) !== null
  );
}

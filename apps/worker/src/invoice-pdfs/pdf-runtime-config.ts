import { ConfigurationError } from "@eyadex/observability";
import { fieldCipherFromEnv, KeyConfigError, type FieldCipher } from "@eyadex/secrets";
import { z } from "zod";

import type { PdfS3Options } from "../shared/blob/s3-pdf-blobs.ts";
import type { PdfLogoS3Options } from "../shared/blob/s3-pdf-logos.ts";
import { pdfTrustedRendererRevision } from "./domain/pdf-render-revision.ts";

/**
 * إعدادات تشغيل PDF الفواتير بعد التحقق منها. مسارات العامل وحدود التنفيذ وميزانيات الجدولة
 * ثوابت في الكود مش إعدادات بيئة (ADR-0043).
 */
export interface PdfRuntimeConfig {
  /** بادئة الـ renderer الموثوقة للـ deployment ده؛ الالتقاط بيصفّي بيها مهامه. */
  readonly rendererRevision: string;
  /** مخزن الـ PDF المختوم. */
  readonly blobs: PdfS3Options;
  /** مخزن الشعارات: هوية قراءة فقط، منفصلة عن هوية مخزن الـ PDF. */
  readonly logos: PdfLogoS3Options;
  /** حلقة مفاتيح `MEDICAL_MASTER_KEY_V<n>` اللي بتختم ظرف الـ PDF. */
  readonly cipher: FieldCipher;
}

const ENABLED = "INVOICE_PDFS_ENABLED";
const RENDERER_REVISION = "INVOICE_PDF_RENDERER_REVISION";
const BLOB_PREFIX = "INVOICE_PDF_BLOB_S3";
const LOGO_PREFIX = "INVOICE_PDF_LOGO_S3";

// اسم المخزن زي ما المتاجر بتشترطه: من 3 لـ 63 حرف، أول وآخر حرف حرف أو رقم، وبينهم نقط وشرطات.
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
// المنطقة صريحة ومن غير قيمة افتراضية: حروف صغيرة وأرقام وشرطات بس.
const REGION = /^[a-z0-9-]+$/;

/** أصل `http(s)` خالص: من غير مستخدم ولا كلمة سر ولا مسار ولا query ولا fragment. */
function isHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

/** غير فارغ بعد إزالة المسافات من الأطراف؛ القيمة نفسها بترجع زي ما هي من غير قصّ. */
const isNonblank = (value: string): boolean => value.trim().length > 0;

/** مواصفة S3 واحدة صارمة، المخزنان بيتحققا بيها بنفس القواعد. */
const s3Spec = z.object({
  endpoint: z.string().refine(isHttpOrigin),
  bucket: z.string().refine((value) => BUCKET.test(value)),
  region: z.string().refine((value) => REGION.test(value)),
  accessKey: z.string().refine(isNonblank),
  secretKey: z.string().refine(isNonblank),
});

/** لاحقة اسم متغيّر البيئة لكل حقل من حقول المخزن. */
const S3_SUFFIX: Readonly<Record<string, string>> = {
  endpoint: "ENDPOINT",
  bucket: "BUCKET",
  region: "REGION",
  accessKey: "ACCESS_KEY",
  secretKey: "SECRET_KEY",
};

/**
 * بيقرا إعدادات مخزن واحد من البيئة. أي متغيّر ناقص أو مش سليم بيرمي `ConfigurationError` باسم
 * المتغيّر نفسه وبس: القيمة عمرها ما بتوصل لأي رسالة.
 *
 * @param env البيئة
 * @param prefix بادئة المتغيّرات: `INVOICE_PDF_BLOB_S3` أو `INVOICE_PDF_LOGO_S3`
 * @returns الإعدادات المتحقَّقة كما جاءت من البيئة
 * @throws ConfigurationError لو أي متغيّر من الخمسة ناقص أو مش بالشكل المسموح
 */
function readS3(env: NodeJS.ProcessEnv, prefix: string): PdfS3Options {
  const values = Object.fromEntries(
    Object.entries(S3_SUFFIX).map(([field, suffix]) => [field, env[`${prefix}_${suffix}`]]),
  );
  const parsed = s3Spec.safeParse(values);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => {
      const suffix = S3_SUFFIX[String(issue.path[0])];
      return suffix === undefined ? prefix : `${prefix}_${suffix}`;
    });
    throw new ConfigurationError("worker", [...new Set(names)]);
  }
  return parsed.data;
}

/**
 * بيقرا إعدادات تشغيل PDF الفواتير من البيئة. المفتاح `INVOICE_PDFS_ENABLED` بيتقرا الأول:
 * ناقص أو فاضي أو `false` معناه التشغيل مقفول وخلاص، ومن غير أي تحقق تاني — مقفول معناه مفيش
 * pool ولا عميل مخزن ولا فحص ولا مؤقّت. `true` بس اللي بيفتح، وأي قيمة تانية (`TRUE` أو `0`
 * أو مسافة زايدة) بتوقف الإقلاع من غير ما القيمة تظهر في الرسالة.
 *
 * بعد الفتح كل الإعدادات مطلوبة، والخطأ بيسمّي المتغيّرات اللي محتاجة تصليح وبس.
 *
 * @param env البيئة
 * @returns الإعدادات المتحقَّقة، أو `null` لو التشغيل مقفول
 * @throws ConfigurationError لو المفتاح مش صحيح أو أي إعداد ناقص أو غير آمن
 */
export function readPdfRuntimeConfig(env: NodeJS.ProcessEnv): PdfRuntimeConfig | null {
  const enabled = env[ENABLED];
  if (enabled === undefined || enabled === "" || enabled === "false") return null;
  if (enabled !== "true") throw new ConfigurationError("worker", [ENABLED]);

  let rendererRevision: string;
  try {
    rendererRevision = pdfTrustedRendererRevision(env[RENDERER_REVISION] ?? "");
  } catch {
    throw new ConfigurationError("worker", [RENDERER_REVISION]);
  }
  const blobs = readS3(env, BLOB_PREFIX);
  const logos = readS3(env, LOGO_PREFIX);
  // الهويتين لازم يفضلوا منفصلين: مفتاح وصول واحد معناه اللي بيقرأ الشعارات يقدر يكتب في مخزن
  // الـ PDF، ونفس المخزن على نفس الأصل معناه الـ PDF المختوم جوّه مخزن الشعارات.
  if (blobs.accessKey === logos.accessKey) {
    throw new ConfigurationError("worker", [
      `${BLOB_PREFIX}_ACCESS_KEY`,
      `${LOGO_PREFIX}_ACCESS_KEY`,
    ]);
  }
  const sameStore =
    new URL(blobs.endpoint).origin === new URL(logos.endpoint).origin &&
    blobs.bucket === logos.bucket;
  if (sameStore) {
    throw new ConfigurationError("worker", [`${BLOB_PREFIX}_BUCKET`, `${LOGO_PREFIX}_BUCKET`]);
  }

  let cipher: FieldCipher;
  try {
    cipher = fieldCipherFromEnv(env);
  } catch (error) {
    // اسم المتغيّر بس: رسالة `KeyConfigError` وسببه ما بيتعادوش في `ConfigurationError`.
    if (error instanceof KeyConfigError) throw new ConfigurationError("worker", [error.variable]);
    throw error;
  }
  return { rendererRevision, blobs, logos, cipher };
}

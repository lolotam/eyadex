import { ConfigurationError } from "@eyadex/observability";

const ENABLED = "INVOICE_PDFS_ENABLED";
const RENDERER_REVISION = "INVOICE_PDF_RENDERER_REVISION";
const READ_PREFIX = "INVOICE_PDF_READ_S3";
/** المخازن التانية اللي مخزن القراءة لازم يفضل منفصل عنها، بترتيب الفحص: الطبي ثم التصدير. */
const PEER_PREFIXES = ["MEDICAL_BLOB_S3", "FINANCE_EXPORT_BLOB_S3"] as const;

// سقف الإصدار 196 مش 250 (سقف العامل): 196 + تلات نقطتين + تلات عدّادات بتلاتاشر رقم = 256،
// وهو عرض عمود الدليل. القيمة بترجع زي ما هي من غير أي قصّ ولا تطبيع.
const RENDERER_REVISION_SHAPE = /^[A-Za-z0-9_.-]{1,196}$/;
// اسم المخزن زي ما المتاجر بتشترطه: من 3 لـ 63 حرف، أول وآخر حرف حرف أو رقم، وبينهم نقط وشرطات.
const BUCKET_SHAPE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
// المنطقة صريحة ومن غير قيمة افتراضية: حروف صغيرة وأرقام وشرطات بس.
const REGION_SHAPE = /^[a-z0-9-]+$/;

/** مخزن قراءة كائنات PDF الفواتير: نفس الحقول الخمسة بتاع العامل وبنفس القواعد. */
export interface InvoicePdfReadOptions {
  /** أصل `http(s)` خالص: من غير مستخدم ولا كلمة سر ولا مسار ولا query ولا fragment. */
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKey: string;
  readonly secretKey: string;
}

/** نتيجة قرار التشغيل الواحد: مراجعة العرض الموثوقة ومخزن القراءة، من غير عميل ولا مؤقّت. */
export interface InvoicePdfApiConfig {
  readonly rendererRevision: string;
  readonly read: InvoicePdfReadOptions;
}

/**
 * أصل `http(s)` خالص لو القيمة كده، وإلا `undefined`: من غير مستخدم ولا كلمة سر ولا مسار ولا
 * query ولا fragment، والنص اللي ما بيتحلّش رابط مش أصل.
 */
function httpOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const web = url.protocol === "http:" || url.protocol === "https:";
  const plain = url.username === "" && url.password === "";
  if (!web || !plain || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    return undefined;
  }
  return url.origin;
}

const isHttpOrigin = (value: unknown): value is string => httpOrigin(value) !== undefined;
const isBucket = (value: unknown): value is string =>
  typeof value === "string" && BUCKET_SHAPE.test(value);
const isRegion = (value: unknown): value is string =>
  typeof value === "string" && REGION_SHAPE.test(value);
/** غير فارغ بعد إزالة المسافات من الأطراف؛ القيمة نفسها بترجع زي ما هي من غير قصّ. */
const isNonblank = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
/** مضبوط: نص مش فاضي. الناقص والفاضي (وغير النص) مش مضبوطين، فما بيتقارنوش. */
const isSet = (value: unknown): value is string => typeof value === "string" && value !== "";

/** الحقول الخمسة بترتيب الجدول: اسم الحقل، لاحقة متغيّر البيئة، ومعيار صحّته. */
const READ_FIELDS = [
  ["endpoint", "ENDPOINT", isHttpOrigin],
  ["bucket", "BUCKET", isBucket],
  ["region", "REGION", isRegion],
  ["accessKey", "ACCESS_KEY", isNonblank],
  ["secretKey", "SECRET_KEY", isNonblank],
] as const;
type ReadCandidates = Record<(typeof READ_FIELDS)[number][0], unknown>;

/** مخزن القراءة بعد التحقق، أو خطأ يسمّي كل حقل غلط بترتيب الجدول مرة واحدة. */
function readStore(env: NodeJS.ProcessEnv): InvoicePdfReadOptions {
  const candidates: ReadCandidates = {
    endpoint: env[`${READ_PREFIX}_ENDPOINT`],
    bucket: env[`${READ_PREFIX}_BUCKET`],
    region: env[`${READ_PREFIX}_REGION`],
    accessKey: env[`${READ_PREFIX}_ACCESS_KEY`],
    secretKey: env[`${READ_PREFIX}_SECRET_KEY`],
  };
  const { endpoint, bucket, region, accessKey, secretKey } = candidates;
  if (
    isHttpOrigin(endpoint) &&
    isBucket(bucket) &&
    isRegion(region) &&
    isNonblank(accessKey) &&
    isNonblank(secretKey)
  ) {
    return { endpoint, bucket, region, accessKey, secretKey };
  }
  // الفشل بيقرا الحقول كلها الأول: أول حقل غلط لوحده كان هيخبي الباقي عن اللي بيصلّح الإعدادات.
  const invalid = READ_FIELDS.filter(([field, , valid]) => !valid(candidates[field])).map(
    ([, suffix]) => `${READ_PREFIX}_${suffix}`,
  );
  throw new ConfigurationError("API", invalid);
}

/**
 * أول تصادم بين مخزن القراءة ومخزن تاني (D11، O5): مفتاح وصول واحد معناه اللي بيقرأ الـ PDF
 * يقدر يدخل مخزن تاني، ونفس الأصل ونفس المخزن معناه الـ PDF المختوم جوّه مخزن تاني. مفاتيح
 * الوصول الأول (الطبي ثم التصدير) وبعدين الأزواج (الأصل، المخزن) بنفس الترتيب. الأصل بيتطبّع
 * بحالته ومنفذه الافتراضي، والسرّ والمنطقة والـ DNS عمرهم ما بيتقارنوا.
 *
 * قطعة واحدة من زوج قرينة مش بتتقارن؛ الزوج الكامل اللي رابطه مش أصل `http(s)` خالص بيترفض
 * باسم رابطه هو وبس. حقول القرينة التانية ما بتتحققش هنا: إقلاعها ليها شروطه.
 *
 * @param env البيئة
 * @param read مخزن القراءة بعد التحقق
 * @returns أسماء المتغيّرات بتاعة أول تصادم (القارئ ثم القرينة)، أو `undefined` لو مفيش تصادم
 */
function firstCollision(
  env: NodeJS.ProcessEnv,
  read: InvoicePdfReadOptions,
): readonly string[] | undefined {
  for (const prefix of PEER_PREFIXES) {
    const peerKey = env[`${prefix}_ACCESS_KEY`];
    if (isSet(peerKey) && peerKey === read.accessKey) {
      return [`${READ_PREFIX}_ACCESS_KEY`, `${prefix}_ACCESS_KEY`];
    }
  }
  const readerOrigin = httpOrigin(read.endpoint);
  for (const prefix of PEER_PREFIXES) {
    const endpoint = env[`${prefix}_ENDPOINT`];
    const bucket = env[`${prefix}_BUCKET`];
    if (!isSet(endpoint) || !isSet(bucket)) continue;
    const peerOrigin = httpOrigin(endpoint);
    if (peerOrigin === undefined) return [`${prefix}_ENDPOINT`];
    if (peerOrigin === readerOrigin && bucket === read.bucket) {
      return [`${READ_PREFIX}_BUCKET`, `${prefix}_BUCKET`];
    }
  }
  return undefined;
}

/**
 * بيقرا قرار تشغيل PDF الفواتير في الـ API من البيئة مرة واحدة، قبل الاستماع. المفتاح
 * `INVOICE_PDFS_ENABLED` بيتقرا الأول: ناقص أو فاضي أو `false` معناه التشغيل مقفول، وبيرجع `null`
 * من غير أي قراءة تانية. `true` بس اللي بيفتح؛ أي قيمة تانية بتوقف الإقلاع باسم المفتاح وبس.
 *
 * بعد الفتح كل حاجة مطلوبة بالترتيب: مراجعة العرض الموثوقة لوحدها، ثم حقول مخزن القراءة الخمسة
 * كلها مرة واحدة، ثم أول تصادم مع مخزن تاني. الخطأ بيسمّي المتغيّرات اللي محتاجة تصليح وبس: ولا
 * قيمة ولا سبب بيوصل للرسالة، ومتغيّرات العامل (`INVOICE_PDF_BLOB_S3_*` و`INVOICE_PDF_LOGO_S3_*`)
 * عمرها ما بتتقرا هنا.
 *
 * @param env البيئة
 * @returns الإعدادات المتحقَّقة زي ما جاءت من البيئة، أو `null` لو التشغيل مقفول
 * @throws ConfigurationError لو المفتاح مش صحيح أو أي إعداد ناقص أو غير آمن
 */
export function readInvoicePdfApiConfig(env: NodeJS.ProcessEnv): InvoicePdfApiConfig | null {
  const enabled = env[ENABLED];
  if (enabled === undefined || enabled === "" || enabled === "false") return null;
  if (enabled !== "true") throw new ConfigurationError("API", [ENABLED]);

  const rendererRevision = env[RENDERER_REVISION];
  if (typeof rendererRevision !== "string" || !RENDERER_REVISION_SHAPE.test(rendererRevision)) {
    throw new ConfigurationError("API", [RENDERER_REVISION]);
  }

  const read = readStore(env);
  const collision = firstCollision(env, read);
  if (collision !== undefined) throw new ConfigurationError("API", collision);
  return { rendererRevision, read };
}

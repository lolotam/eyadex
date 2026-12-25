import {
  GetBucketVersioningCommand,
  GetObjectCommand,
  S3Client,
  type GetBucketVersioningCommandOutput,
  type GetObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { ConfigurationError } from "@eyadex/observability";
import { PassThrough, Readable } from "node:stream";

import type { InvoicePdfReadOptions } from "./invoice-pdf-api-config.ts";

/** واحد كائن مشفّر اتقرا من المخزن: تدفق قابل للإلغاء وطوله اللي المخزن نفسه قال عليه. */
export interface InvoicePdfObjectSource {
  readonly source: Readable;
  readonly storedLength: number;
}

const PROBE_TIMEOUT_MS = 30_000;
const BUCKET_VARIABLE = "INVOICE_PDF_READ_S3_BUCKET";
/** أطول كائن مختوم ممكن لأكبر PDF (5 MiB نص صريح) مع سجلات الختم. */
const MAX_STORED_LENGTH = 7_290_332;
const UUID_SEGMENT = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** مفتاح التخزين بالظبط: عيادة، ثم `invoice-pdfs`، ثم المهمة، ثم محاولة الرفع؛ من غير أي زيادة. */
const STORAGE_KEY = new RegExp(
  `^clinic/${UUID_SEGMENT}/invoice-pdfs/${UUID_SEGMENT}/${UUID_SEGMENT}$`,
);
/** الخطأ الواحد اللي بيطلع من المخزن ده: نص ثابت، جديد كل مرة، ومن غير سبب. */
const unavailable = (): Error => new Error("invoice_pdf_object_unavailable");
const bucketRefused = (): ConfigurationError => new ConfigurationError("API", [BUCKET_VARIABLE]);

/** الطول من رد الـ `GET` نفسه: رقم صحيح آمن من 1 لحد أطول كائن مختوم، من غير أي تحويل. */
const isStoredLength = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= MAX_STORED_LENGTH;

/**
 * بيفحص رد الـ `GET` ويسلّم تدفق آمن للقارئ، أو بيرفض قبل ما أي تدفق يطلع بره.
 *
 * القارئ بياخد تدفق وسيط مش جسم الـ HTTP نفسه: كل خطأ من الجسم أو إجهاض من النداء بيبقى
 * الخطأ الثابت، والقارئ لو ضيّع التدفق الجسم بيتقفل معاه. الإجهاض بيفضل شغّال طول القراءة مش
 * بس لحد وصول الرؤوس.
 *
 * @param response رد الـ `GetObject`
 * @param signal إشارة إلغاء النداء
 * @returns التدفق الوسيط وطول الكائن المختوم
 * @throws Error لو الجسم مش تدفق ثنائي أو الطول مش مقبول أو النداء أُجهض وقت التسليم
 */
/** تدفق ثنائي بس: الوضع النصّي (objectMode أو encoding) بيدخّل في القارئ قيم مش بايتات. */
const isBinary = (body: Readable): boolean =>
  !body.readableObjectMode && body.readableEncoding === null;

/**
 * بيقفل جسم مش هيتسلّم: مستمع فاضي قبل القفل، لأن خطأ المقسّم أثناء القفل من غير مستمع بيضرب
 * العملية.
 */
const discard = (body: unknown): void => {
  if (!(body instanceof Readable)) return;
  body.on("error", () => undefined);
  body.destroy();
};

function handOver(
  response: GetObjectCommandOutput | undefined,
  signal: AbortSignal,
): InvoicePdfObjectSource {
  const body = response?.Body;
  const storedLength = response?.ContentLength;
  if (!(body instanceof Readable) || !isBinary(body) || !isStoredLength(storedLength)) {
    // الجسم المرفوض بيتقفل هنا: تدفق من غير قارئ بيفضل ماسك الاتصال ومساحته.
    discard(body);
    throw unavailable();
  }
  const safe = new PassThrough({ highWaterMark: 65_536 });
  let settled = false;
  // تدفق ناقص لازم يوقّف القارئ بخطأ، مش بنهاية صامتة تبان ملف كامل.
  const fail = () => {
    if (!settled) safe.destroy(unavailable());
  };
  // المستمع ده عمره ما بيتشال: Node ممكن يطلّع خطأ الجسم بعد قفل المقسّم، ومن غير مستمع بيضرب العملية.
  body.on("error", fail);
  body.once("close", () => {
    if (!body.readableEnded) fail();
  });
  const stop = () => {
    body.destroy();
    safe.destroy(unavailable());
  };
  safe.once("close", () => {
    settled = true;
    signal.removeEventListener("abort", stop);
    body.destroy();
  });
  // مستمع فاضي دايم: `error` من غير مستمع بيضرب العملية، والقارئ ممكن يوصل بعد الفشل.
  safe.on("error", () => undefined);
  signal.addEventListener("abort", stop, { once: true });
  body.pipe(safe);
  // الإجهاض ممكن يحصل بين وصول الرؤوس والتسليم: بيتفحص تاني قبل ما التدفق يطلع.
  if (signal.aborted) {
    stop();
    throw unavailable();
  }
  return { source: safe, storedLength };
}

/**
 * مخزن قراءة كائنات PDF الفواتير المختومة على S3 متوافق: هوية قراءة فقط، رابط خاص صريح، وطلب
 * واحد لكل عملية. الـ `GET` الواحد بيتبعت زي ما هو (المخزن والمفتاح بس)، ومن غير إعادة محاولة
 * مهما كان الجواب، ومن غير `HEAD` ولا `PUT` ولا حذف ولا عرض ولا رابط عام. الغياب والرفض والعطل
 * كلهم خطأ واحد ثابت: المخزن ما بيقولش مفتاح غايب ولا مخزن غايب، والقارئ ما بيدّعيش غيره.
 */
export class S3InvoicePdfObjects {
  readonly #client: S3Client;
  readonly #bucket: string;
  #closed = false;
  /** الفحوص الشغّالة: القفل بيقطعها كلها، وكل فحص بيشيل نفسه لما يخلص. */
  readonly #probes = new Set<AbortController>();

  constructor(options: InvoicePdfReadOptions) {
    this.#bucket = options.bucket;
    this.#client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: true,
      // الـ SDK كان هيعيد الطلب المرفوض أو المقطوع: قراءة واحدة معناها طلب واحد على السلك.
      maxAttempts: 1,
      credentials: { accessKeyId: options.accessKey, secretAccessKey: options.secretKey },
    });
  }

  /**
   * بيثبت إن المخزن مش مفعّل عليه الـ versioning قبل ما الـ API يبدأ يستمع: تعطيله بعد كده
   * مش بيمسح النسخ القديمة، والنسخة القديمة من ملف مختوم بتفضل قابلة للفتح. الفحص الواحد هو
   * `GetBucketVersioning`، والنجاح الوحيد هو رد ناجح من غير حالة (`Status` غير موجود). أي حاجة
   * تانية — حالة موجودة، مخزن مرفوض أو غايب، عطل، مهلة — بتوقف الإقلاع باسم المتغيّر وبس.
   *
   * سقف 30 ثانية قاسي: الاتصال بيتقطع، نجاح بيتأخر بعد السقف مش بيتفتح، ورفض متأخر بيتشاف فما
   * بيضربش العملية، والمؤقّت بيتشال. الفحص ده بيانات مخزّن مش إثبات لحق الـ `GET`.
   *
   * إشارة الإيقاف بتقطع الفحص الشغّال زي السقف، وقفل العميل بيعمل مثلها: رد بيوصل بعد أي حد منهم
   * مش نجاح، والإقلاع اللي اتوقف عمره ما بيسمع "المخزن ثابت".
   *
   * @param signal إشارة إيقاف الإقلاع (اختيارية)
   * @returns وعد بيقف لما المخزن يثبت
   * @throws ConfigurationError لو المخزن مفعّل عليه الـ versioning أو الفحص فُصل أو العميل اتقفل
   */
  async verifyBucket(signal?: AbortSignal): Promise<void> {
    if (this.#closed || signal?.aborted) throw bucketRefused();
    const control = new AbortController();
    this.#probes.add(control);
    let timer: NodeJS.Timeout | undefined;
    // السباق بين الرد والسقف والقطع: اللي يخلص الأول بيقفل النتيجة، وكلهم عندهم متابع فرفض متأخر
    // مش بيتساب من غير متابع.
    const cut = new Promise<never>((_resolve, reject) => {
      control.signal.addEventListener(
        "abort",
        () => reject(new Error("invoice_pdf_bucket_probe_cut")),
        { once: true },
      );
    });
    const cap = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("invoice_pdf_bucket_probe_timeout"));
        control.abort();
      }, PROBE_TIMEOUT_MS);
    });
    const stop = (): void => control.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const result: GetBucketVersioningCommandOutput | undefined = await Promise.race([
        this.#client.send(new GetBucketVersioningCommand({ Bucket: this.#bucket }), {
          abortSignal: control.signal,
        }),
        cap,
        cut,
      ]);
      // النجاح المتأخر بعد القطع مرفوض حتى لو السباق خلص قبل ما سببه يوصل.
      if (this.#closed || signal?.aborted || control.signal.aborted) {
        throw new Error("invoice_pdf_bucket_probe_cut");
      }
      if (result === undefined || result.Status !== undefined) {
        throw new Error("invoice_pdf_bucket_versioned");
      }
    } catch {
      throw bucketRefused();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      this.#probes.delete(control);
    }
  }

  /**
   * بيقرأ كائن PDF مختوم مرة واحدة وبيوقف القراءة عند الإلغاء.
   * @param key مفتاح التخزين المتحقق منه
   * @param signal إشارة إلغاء الطلب والقراءة
   * @returns الكائن المشفّر وطوله المخزّن
   * @throws Error لو العميل اتقفل أو النداء أُجهض أو المفتاح غلط أو الكائن غايب أو الرد أو الطول غلط
   */
  async get(key: string, signal: AbortSignal): Promise<InvoicePdfObjectSource> {
    // الفحص قبل أي اتصال: مفتاح غلط أو نداء أُجهض أو عميل اتقفل ما بيتبعتش خالص.
    if (this.#closed || signal.aborted || !STORAGE_KEY.test(key)) throw unavailable();
    let response: GetObjectCommandOutput | undefined;
    try {
      response = await this.#client.send(new GetObjectCommand({ Bucket: this.#bucket, Key: key }), {
        abortSignal: signal,
      });
    } catch {
      throw unavailable();
    }
    // العميل اتقفل وقت النداء: الرد المتأخر مش بيتسلّم، وجسمه بيتقفل هنا.
    if (this.#closed) {
      discard(response?.Body);
      throw unavailable();
    }
    return handOver(response, signal);
  }

  /**
   * بيقفل العميل مرة واحدة؛ أي نداء تاني عليه ما بيفعل حاجة. طلب شغّال بيتقطع، وفحص شغّال
   * بيرفض بدل ما يفضل مستني.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const control of this.#probes) control.abort();
    this.#probes.clear();
    this.#client.destroy();
  }
}

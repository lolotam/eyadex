import { ConfigurationError } from "@eyadex/observability";
import {
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  PdfCauseError,
  isPdfStorageKey,
  type PdfFailureCause,
} from "../../invoice-pdfs/domain/pdf-artifact.ts";
import type { PdfBlobStore } from "../../invoice-pdfs/ports/pdf-blob-store.ts";

export interface PdfS3Options {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKey: string;
  readonly secretKey: string;
}

/** أخطاء العميل اللي مش دائمة: مهلة، تعارض، شرط مسبق فاشل، أو تحديد معدل. */
const TRANSIENT_CLIENT_ERRORS = new Set([408, 409, 412, 429]);
/** سقف عمليات التحكم القصيرة (metadata، HEAD، DELETE). */
const CONTROL_TIMEOUT_MS = 30_000;
const requireKey = (key: string) => {
  if (!isPdfStorageKey(key)) throw new TypeError("invalid_pdf_key");
};
const statusOf = (e: unknown): number | undefined =>
  typeof e === "object" && e !== null
    ? (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    : undefined;
/**
 * رمز الخطأ اللي الـ SDK حلّله من جسم الرد. على `HEAD` مفيش جسم أصلًا، فالرمز بيفضل غير
 * موجود سواء الغياب لمفتاح أو لمخزن؛ الغياب هناك بيتأكد من المخزن نفسه (`#confirmBucket`).
 */
const errorCode = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && typeof (e as { Code?: unknown }).Code === "string"
    ? (e as { Code: string }).Code
    : undefined;
/** غياب كائن: 404 من غير `NoSuchBucket`، اللي إعداد غلط مش غياب. */
const absent = (e: unknown) => statusOf(e) === 404 && errorCode(e) !== "NoSuchBucket";
/** سبب الفشل الثابت: الخطأ الدائم بيفضل مرئي بدل ما يبان كتعطّل مؤقت. */
const causeOf = (e: unknown): PdfFailureCause => {
  if (e instanceof ConfigurationError) return "pdf_store_misconfigured";
  if (errorCode(e) === "NoSuchBucket") return "pdf_store_misconfigured";
  const status = statusOf(e);
  if (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    !TRANSIENT_CLIENT_ERRORS.has(status)
  ) {
    return "pdf_store_rejected";
  }
  return "pdf_store_unavailable";
};

/** Explicit credentials, private requests, invoice PDF prefix only; no listing. */
export class S3PdfBlobs implements PdfBlobStore {
  readonly #client: S3Client;
  constructor(private readonly options: PdfS3Options) {
    this.#client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: true,
      // Known-length ciphertext already has authenticated records/footer; avoid optional AWS chunk
      // trailers so compatible private stores receive the exact sealed object and ContentLength.
      requestChecksumCalculation: "WHEN_REQUIRED",
      // The SDK would otherwise resubmit a PUT the server may have applied; one PUT per allocation
      // means one wire request, whatever the answer was.
      maxAttempts: 1,
      credentials: { accessKeyId: options.accessKey, secretAccessKey: options.secretKey },
    });
  }

  /**
   * Check metadata before claiming any job; suspending versioning cannot erase old versions.
   *
   * @param signal إشارة النداء الاختيارية؛ إجهاضها بيرجع سببها كما هو
   * @throws ConfigurationError لو الفحص فشل من غير إجهاض من النداء
   */
  async verifyBucket(signal?: AbortSignal): Promise<void> {
    try {
      const result = await this.#send(
        (abortSignal) =>
          this.#client.send(new GetBucketVersioningCommand({ Bucket: this.options.bucket }), {
            abortSignal,
          }),
        signal,
      );
      if (result.Status !== undefined) throw new Error("versioned");
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new ConfigurationError(
        "worker",
        ["INVOICE_PDF_BLOB_S3_BUCKET"],
        "requires a verified never-versioned invoice PDF bucket",
      );
    }
  }

  /** @inheritdoc */
  async put(
    key: string,
    file: Parameters<PdfBlobStore["put"]>[1],
    signal: AbortSignal,
  ): Promise<void> {
    requireKey(key);
    signal.throwIfAborted();
    const sourceFailure = new AbortController();
    // The caller's signal is the only deadline: the adapter keeps no fallback of its own.
    const upload = AbortSignal.any([signal, sourceFailure.signal]);
    let body: ReturnType<typeof file.ciphertext> | undefined;
    let closed = Promise.resolve();
    const stop = () => body?.destroy();
    try {
      const stream = file.ciphertext();
      body = stream;
      // Observed from the first moment, so a stream that closes before the finally cannot slip past it.
      closed = new Promise<void>((resolve) => stream.once("close", resolve));
      // A Readable error is not forwarded by pipe(). Abort the in-flight HTTP request too.
      stream.once("error", (error) => sourceFailure.abort(error));
      upload.throwIfAborted();
      upload.addEventListener("abort", stop, { once: true });
      await this.#client.send(
        new PutObjectCommand({
          Bucket: this.options.bucket,
          Key: key,
          IfNoneMatch: "*",
          Body: stream,
          ContentLength: file.storedLength,
          ContentType: "application/octet-stream",
          Tagging: "eyadex-kind=invoice-pdf",
        }),
        { abortSignal: upload },
      );
      upload.throwIfAborted();
    } catch (error) {
      // The caller owns the reason it aborted; rethrow that reason so a lease or deadline abort
      // stays distinguishable from an explicit cancellation.
      if (signal.aborted) throw signal.reason ?? error;
      const cause = sourceFailure.signal.aborted ? sourceFailure.signal.reason : error;
      throw new PdfCauseError(causeOf(cause), { cause });
    } finally {
      upload.removeEventListener("abort", stop);
      body?.destroy();
      // The sealed file is the caller's to dispose only once its bytes are done with the wire.
      await closed;
    }
  }

  /** @inheritdoc */
  async delete(key: string, signal: AbortSignal): Promise<void> {
    requireKey(key);
    try {
      await this.#send(
        (abortSignal) =>
          this.#client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }), {
            abortSignal,
          }),
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (absent(error)) return;
      throw new PdfCauseError(causeOf(error), { cause: error });
    }
  }

  /** @inheritdoc */
  async exists(key: string, signal: AbortSignal): Promise<boolean> {
    requireKey(key);
    try {
      await this.#send(
        (abortSignal) =>
          this.#client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }), {
            abortSignal,
          }),
        signal,
      );
      return true;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (absent(error)) return this.#confirmBucket(signal);
      throw new PdfCauseError(causeOf(error), { cause: error });
    }
  }

  /**
   * جواب `HEAD` ما بيجيبش جسم، فالـ 404 بتاعه ما بيقدرش يسمّي مخزن ناقص. قبل الغياب يُتصدَّق،
   * المخزن نفسه بيتسأل: مخزن المتجر سمّاه ناقص إعداد غلط، وأي عطل تاني في الفحص ده بيطلع مصنّف
   * عمره ما كغياب. الـ 404 العاري بيفضل بالقراءة القديمة (كائن غايب): المتجر ما سمّاش مخزن ناقص.
   */
  async #confirmBucket(signal: AbortSignal): Promise<boolean> {
    try {
      await this.#send(
        (abortSignal) =>
          this.#client.send(new GetBucketVersioningCommand({ Bucket: this.options.bucket }), {
            abortSignal,
          }),
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (errorCode(error) === "NoSuchBucket" || statusOf(error) !== 404) {
        throw new PdfCauseError(causeOf(error), { cause: error });
      }
    }
    return false;
  }

  /**
   * ينفّذ طلب بإشارة مركّبة من إشارة النداء وسقف ثابت: إجهاض النداء بيرجع سببه كما هو قبل أي
   * تصنيف، وأي خطأ تاني بيرجع للنداء العلوي يصنّفه.
   */
  async #send<T>(
    run: (abortSignal: AbortSignal) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    signal?.throwIfAborted();
    const control = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
    const abortSignal = signal === undefined ? control : AbortSignal.any([signal, control]);
    try {
      return await run(abortSignal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    }
  }

  close(): void {
    this.#client.destroy();
  }
}

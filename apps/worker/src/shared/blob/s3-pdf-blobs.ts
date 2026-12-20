import { ConfigurationError } from "@eyadex/observability";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  GetBucketVersioningCommand,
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
const requireKey = (key: string) => {
  if (!isPdfStorageKey(key)) throw new TypeError("invalid_pdf_key");
};
const statusOf = (e: unknown): number | undefined =>
  typeof e === "object" && e !== null
    ? (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    : undefined;
const absent = (e: unknown) => statusOf(e) === 404;
/** سبب الفشل الثابت: الخطأ الدائم بيفضل مرئي بدل ما يبان كتعطّل مؤقت. */
const causeOf = (e: unknown): PdfFailureCause => {
  if (e instanceof ConfigurationError) return "pdf_store_misconfigured";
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
      credentials: { accessKeyId: options.accessKey, secretAccessKey: options.secretKey },
    });
  }

  /** Check metadata before claiming any job; suspending versioning cannot erase old versions. */
  async verifyBucket(): Promise<void> {
    try {
      const result = await this.#client.send(
        new GetBucketVersioningCommand({ Bucket: this.options.bucket }),
        { abortSignal: AbortSignal.timeout(30_000) },
      );
      if (result.Status !== undefined) throw new Error("versioned");
    } catch {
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
    const upload = AbortSignal.any([signal, sourceFailure.signal, AbortSignal.timeout(300_000)]);
    let body: ReturnType<typeof file.ciphertext> | undefined;
    const stop = () => body?.destroy();
    try {
      body = file.ciphertext();
      // A Readable error is not forwarded by pipe(). Abort the in-flight HTTP request too.
      body.once("error", (error) => sourceFailure.abort(error));
      upload.throwIfAborted();
      upload.addEventListener("abort", stop, { once: true });
      await this.#client.send(
        new PutObjectCommand({
          Bucket: this.options.bucket,
          Key: key,
          IfNoneMatch: "*",
          Body: body,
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
    }
  }

  /** @inheritdoc */
  async delete(key: string): Promise<void> {
    requireKey(key);
    try {
      await this.#client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      if (absent(e)) return;
      throw new PdfCauseError(causeOf(e), { cause: e });
    }
  }

  /** @inheritdoc */
  async exists(key: string): Promise<boolean> {
    requireKey(key);
    try {
      await this.#client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }), {
        abortSignal: AbortSignal.timeout(30_000),
      });
      return true;
    } catch (e) {
      if (absent(e)) return false;
      throw new PdfCauseError(causeOf(e), { cause: e });
    }
  }

  close(): void {
    this.#client.destroy();
  }
}

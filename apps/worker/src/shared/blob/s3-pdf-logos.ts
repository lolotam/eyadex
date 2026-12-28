import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";

import { PdfCauseError } from "../../invoice-pdfs/domain/pdf-artifact.ts";
import {
  PDF_LOGO_MAX_BYTES,
  isPdfLogoBytes,
  isPdfLogoKey,
} from "../../invoice-pdfs/domain/pdf-logo.ts";
import type { PdfLogoSource } from "../../invoice-pdfs/ports/pdf-logo-source.ts";

export interface PdfLogoS3Options {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKey: string;
  readonly secretKey: string;
}

/** المفتاح والصلاحية اتُحقّقا قبل أي طلب؛ 403 و404 العارية رفض دائم، وأي حاجة تانية تعطّل. */
const REJECTED_STATUSES = new Set([403, 404]);
const statusOf = (e: unknown): number | undefined =>
  typeof e === "object" && e !== null
    ? (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    : undefined;
/**
 * رمز الخطأ اللي الـ SDK حلّله من جسم الرد: مخزن المتجر سمّاه ناقص إعداد غلط مهما كانت الحالة،
 * مش رفض لهذا الطلب ولا غياب. الـ 404 العاري مفيش فيه رمز، فبيفضل رفض دائم.
 */
const errorCode = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && typeof (e as { Code?: unknown }).Code === "string"
    ? (e as { Code: string }).Code
    : undefined;

/**
 * Reads one logo object with GET and nothing else: no listing, no write, no attachment prefix.
 * Explicit credentials, path-style requests, a private store.
 */
export class S3PdfLogos implements PdfLogoSource {
  readonly #client: S3Client;
  readonly #bucket: string;

  constructor(options: PdfLogoS3Options) {
    this.#bucket = options.bucket;
    this.#client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: true,
      // A retried GET is harmless to the store but doubles the load during an outage; one attempt,
      // and the attempt's own cap decides.
      maxAttempts: 1,
      // One GET per render gains nothing from a warm socket, and without keep-alive a response that
      // stops short of its Content-Length closes the connection at once instead of idling until the
      // server's keep-alive timer, so a broken body surfaces now.
      requestHandler: {
        httpAgent: new HttpAgent({ keepAlive: false }),
        httpsAgent: new HttpsAgent({ keepAlive: false }),
      },
      credentials: { accessKeyId: options.accessKey, secretAccessKey: options.secretKey },
    });
  }

  /** @inheritdoc */
  async get(
    clinicId: string,
    logoKey: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<Buffer> {
    if (!isPdfLogoKey(clinicId, logoKey)) throw new PdfCauseError("pdf_invalid_model");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new TypeError("invalid_pdf_logo_timeout");
    }
    signal.throwIfAborted();
    const cap = AbortSignal.timeout(timeoutMs);
    const request = AbortSignal.any([signal, cap]);
    try {
      const response = await this.#client.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: logoKey }),
        { abortSignal: request },
      );
      return await readLogo(response.Body as Readable | undefined, response.ContentLength);
    } catch (error) {
      // The job's own abort keeps its reason; the cap and every store fault are classified here.
      if (signal.aborted) throw signal.reason;
      if (error instanceof PdfCauseError) throw error;
      const cause = cap.aborted ? "pdf_store_unavailable" : causeOf(error);
      throw new PdfCauseError(cause, { cause: error });
    }
  }

  close(): void {
    this.#client.destroy();
  }
}

/** سبب فشل الجلب: المخزن الناقص إعداد غلط قبل أي تصنيف بالحالة؛ 403 و404 العارية رفض دائم؛ والباقي تعطّل. */
function causeOf(error: unknown): PdfCauseError["pdfCause"] {
  if (errorCode(error) === "NoSuchBucket") return "pdf_store_misconfigured";
  const status = statusOf(error);
  return status !== undefined && REJECTED_STATUSES.has(status)
    ? "pdf_store_rejected"
    : "pdf_store_unavailable";
}

/**
 * يجمع بايتات الجسم بحدّ الميجا بايت على اللي بيوصف فعلًا، مش على الطول المُعلن: الطول ممكن
 * يكون غلط أو ناقص. الزيادة بتدمّر السلسلة على طول عشان المخزن يوقف الإرسال.
 *
 * @throws PdfCauseError بـ `pdf_invalid_model` لجسم فاضي أو غير صورة أو فوق الحدّ
 */
async function readLogo(
  body: Readable | undefined,
  contentLength: number | undefined,
): Promise<Buffer> {
  if (body === undefined) throw new PdfCauseError("pdf_invalid_model");
  if (contentLength !== undefined && contentLength > PDF_LOGO_MAX_BYTES) {
    body.destroy();
    throw new PdfCauseError("pdf_invalid_model");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.byteLength;
    if (total > PDF_LOGO_MAX_BYTES) {
      body.destroy();
      throw new PdfCauseError("pdf_invalid_model");
    }
    chunks.push(buffer);
  }
  const bytes = Buffer.concat(chunks, total);
  if (!isPdfLogoBytes(bytes)) throw new PdfCauseError("pdf_invalid_model");
  return bytes;
}

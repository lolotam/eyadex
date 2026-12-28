import { ApiError } from "../api-error";

/** The largest invoice PDF the API delivers: 5 MiB of plaintext (ADR-0044 §4, C2). */
const PDF_MAX_BYTES = 5_242_880;

const PDF_TYPE = "application/pdf";

/**
 * Reads a PDF answer and hands nothing back until all of it is within the bound: `application/pdf` only,
 * and 1…5,242,880 bytes. The body is read through its stream, so one that runs past the limit is cut off
 * there instead of being buffered to its end.
 *
 * Any other outcome — another type, an empty, oversized or broken body — is one sanitized `unknown`: no
 * byte, size or header value of the refused body is kept.
 */
export async function readPdf(response: Response): Promise<Blob> {
  const refused = (): ApiError => new ApiError("unknown");
  const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  const length = response.headers.get("content-length");
  const body = response.body;
  // The type and a declared length are judged before the first byte is read; a refusal closes the body.
  if (type !== PDF_TYPE || body === null || (length !== null && Number(length) > PDF_MAX_BYTES)) {
    await body?.cancel().catch(() => undefined);
    throw refused();
  }
  const reader = body.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      // Past the bound the read stops here: the rest of the body is never pulled in.
      if (size > PDF_MAX_BYTES) break;
      // Kept on a plain buffer of its own: a Blob is built from ArrayBuffer-backed views only.
      const part = new Uint8Array(new ArrayBuffer(value.byteLength));
      part.set(value);
      parts.push(part);
    }
  } catch {
    // The caller's signal is read by the transport, which answers an aborted call with its reason.
    throw refused();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  // An empty body is no document; an overrun is the one cut off above.
  if (size === 0 || size > PDF_MAX_BYTES) throw refused();
  return new Blob(parts, { type: PDF_TYPE });
}

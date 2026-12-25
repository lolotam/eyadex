import { Readable } from "node:stream";

import { SealedFile, type FieldCipher, type FieldRef } from "@eyadex/secrets";

import { ApiError } from "../../../../shared/errors.ts";
import {
  hasPdfPrefix,
  hasSealingVersion,
  invoicePdfSealRef,
  invoicePdfStorageKey,
  isCanonicalUuid,
  isPdfByteLength,
  isPdfCipherKeyVersion,
  isStoredLengthWithin,
  maxStoredLength,
} from "../../domain/invoice-pdf-object.ts";
import type { InvoicePdfObjects } from "../../ports/invoice-pdf-objects.ts";

/** هدف قراءة واحد: الحزمة المنشورة اللي القرار الأول حدّدها، مش مدخلات عميل. */
export interface InvoicePdfReadTarget {
  readonly clinicId: string;
  readonly jobId: string;
  readonly uploadId: string;
  readonly storageKey: string;
  /** إصدار الختم المسجّل في دفتر الأدلة. */
  readonly cipherKeyVersion: number;
  /** طول الـ PDF الصريح بالبايت، من `byte_length` المحوّل بدقة. */
  readonly byteLength: number;
}

/** إشارات داخلية للمنادي؛ مش جزء من أي عقد HTTP. */
export interface InvoicePdfReadHooks {
  /** بيتنادي مرة واحدة على الأكثر قبل الرفض لو الملف المؤقت المشفّر ما اتشالش أو ما اتقفلش. */
  readonly onCleanupFailure?: () => void;
}

/** مصدر الكائنات المشفّرة وحلقة مفاتيح القراءة؛ مفيش فيه طريقة للكتابة. */
type ReaderDeps = {
  readonly objects: InvoicePdfObjects;
  readonly cipher: Pick<FieldCipher, "openBytes">;
};

const ignoreBodyError = () => {};

/**
 * بيقرأ أثر PDF واحد وبيتحقق منه بالكامل قبل ما يرجّع البايتات.
 *
 * أي فشل بيخليه يرفض بنفس الخطأ: الهدف malformed، الإلغاء، القراءة من المخزن، التدفقات، التحقق،
 * التجميع أو التنظيف. البايتات الرفضت عمرها ما تطلع، والنجاح ما بيخلص غير بعد ما التنظيف يخلص.
 *
 * @param deps مصدر الكائنات وحلقة مفاتيح القراءة
 * @param target هدف القراءة
 * @param signal إشارة إلغاء واحدة من المنادي
 * @param hooks إشارات داخلية اختيارية
 * @returns الـ PDF الصريح في buffer واحد، أو بيرفض بخطأ `pdf_render_failed` جديد
 */
export async function readInvoicePdf(
  deps: ReaderDeps,
  target: InvoicePdfReadTarget,
  signal: AbortSignal,
  hooks?: InvoicePdfReadHooks,
): Promise<Buffer> {
  try {
    return await read(deps, target, signal, hooks?.onCleanupFailure);
  } catch {
    // One answer for every failure: which check refused, or the text of a store error, would tell a caller
    // what it reached and can carry a storage path or an identifier.
    throw new ApiError("pdf_render_failed");
  }
}

async function read(
  deps: ReaderDeps,
  target: InvoicePdfReadTarget,
  signal: AbortSignal,
  onCleanupFailure: (() => void) | undefined,
): Promise<Buffer> {
  signal.throwIfAborted();
  const { clinicId, jobId, uploadId } = target;
  // The target is judged in full before any object I/O, so a malformed one never reaches the store.
  if (!isCanonicalUuid(clinicId) || !isCanonicalUuid(jobId) || !isCanonicalUuid(uploadId)) {
    throw new TypeError("invoice_pdf_target_invalid");
  }
  const key = invoicePdfStorageKey(clinicId, jobId, uploadId);
  if (target.storageKey !== key) throw new TypeError("invoice_pdf_target_invalid");
  if (!isPdfCipherKeyVersion(target.cipherKeyVersion) || !isPdfByteLength(target.byteLength)) {
    throw new TypeError("invoice_pdf_target_invalid");
  }
  const maxStored = maxStoredLength(target.byteLength);
  const cipher = readOnlyCipher(deps.cipher, target.cipherKeyVersion);

  const object = await deps.objects.get(key, signal);
  // From here the body belongs to the reader: it is closed on every exit, the ones before receive included.
  const source = object?.source;
  let file: SealedFile | undefined;
  let bytes: Buffer;
  try {
    signal.throwIfAborted();
    const storedLength = object?.storedLength;
    if (!isStoredLengthWithin(storedLength, maxStored)) {
      throw new TypeError("invoice_pdf_object_invalid");
    }
    file = await SealedFile.receive(
      source,
      cipher,
      clinicId,
      invoicePdfSealRef(jobId, uploadId),
      signal,
      storedLength,
      onCleanupFailure,
    );
    signal.throwIfAborted();
    if ((await file.verify(signal)) !== target.byteLength) {
      throw new Error("invoice_pdf_length_mismatch");
    }
    signal.throwIfAborted();
    bytes = await collectPlaintext(file, target.byteLength, signal);
  } catch (error) {
    await release(source, file, onCleanupFailure);
    throw error;
  }
  // The document is delivered only when cleanup succeeded and the caller is still waiting. A cleanup
  // that failed is a failure, complete bytes or not: the spool they came from may still be on disk.
  if ((await release(source, file, onCleanupFailure)) || signal.aborted) {
    bytes.fill(0);
    throw new Error("invoice_pdf_read_not_delivered");
  }
  return bytes;
}

// The ledger's version is the only one this read may use. Every record of both passes goes through here,
// the final record included, so a record sealed under another version of the same ring is refused before
// any key is consulted, even when that version is loaded. Sealing always throws: a reader never mints.
function readOnlyCipher(
  cipher: Pick<FieldCipher, "openBytes">,
  keyVersion: number,
): Pick<FieldCipher, "sealBytes" | "openBytes"> {
  return {
    sealBytes: (): never => {
      throw new TypeError("invoice_pdf_cipher_read_only");
    },
    openBytes: (clinicId: string, chunkRef: FieldRef, envelope: string): Buffer => {
      if (!hasSealingVersion(envelope, keyVersion)) {
        throw new TypeError("invoice_pdf_key_version_mismatch");
      }
      return cipher.openBytes(clinicId, chunkRef, envelope);
    },
  };
}

async function collectPlaintext(
  file: SealedFile,
  byteLength: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const bytes = Buffer.alloc(byteLength);
  const chunks = file.plaintext(signal);
  let filled = 0;
  try {
    // The pass runs to its end on purpose, even once the buffer is full: only the final record commits the
    // digest, and the check for trailing data runs after it.
    for (;;) {
      const next = await chunks.next();
      signal.throwIfAborted();
      if (next.done) break;
      const chunk = next.value;
      // Judged before the copy, so a second pass that yields more than the first one verified never writes
      // past the buffer.
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > byteLength - filled) {
        throw new Error("invoice_pdf_plaintext_invalid");
      }
      bytes.set(chunk, filled);
      filled += chunk.byteLength;
    }
    if (filled !== byteLength) throw new Error("invoice_pdf_plaintext_length");
    if (!hasPdfPrefix(bytes)) throw new Error("invoice_pdf_not_pdf");
    return bytes;
  } catch (error) {
    // Nothing of a refused document outlives the call.
    bytes.fill(0);
    throw error;
  } finally {
    // An iteration that stopped early still holds its generator open.
    await chunks.return(undefined);
  }
}

// Every exit goes through here, success included, and nothing settles before it finishes. `true` means the
// spool could not be removed, which the caller latches on: a ciphertext file left behind outlives the request.
async function release(
  source: Readable | undefined,
  file: SealedFile | undefined,
  onCleanupFailure: (() => void) | undefined,
): Promise<boolean> {
  // receive() destroys the body it consumed; this covers the refusals that happen before it is called.
  // A body destroyed this early has no error handler yet, and a teardown that reports a failure would raise
  // an uncaught 'error' event in the middle of a refusal.
  if (source instanceof Readable && !source.destroyed) source.once("error", ignoreBodyError);
  source?.destroy();
  if (file === undefined) return false;
  try {
    await file.dispose();
    return false;
  } catch {
    try {
      onCleanupFailure?.();
    } catch {
      // The hook is the caller's; its own failure must not skip the zeroing of the bytes it refuses.
    }
    return true;
  }
}

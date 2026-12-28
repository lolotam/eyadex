import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect } from "vitest";
import { SealedFile, fieldCipherFromEnv, type FieldCipher, type FieldRef } from "@eyadex/secrets";

import { ApiError } from "../../../shared/errors.ts";
import type { InvoicePdfObject, InvoicePdfObjects } from "../ports/invoice-pdf-objects.ts";
import type { InvoicePdfReadTarget } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";

export const CLINIC_ID = "0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e7f";
export const OTHER_CLINIC_ID = "0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e00";
export const JOB_ID = "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f80";
export const OTHER_JOB_ID = "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f00";
export const UPLOAD_ID = "0192f3a3-8d4e-9f60-ab32-4c5d6e7f8091";
export const OTHER_UPLOAD_ID = "0192f3a3-8d4e-9f60-ab32-4c5d6e7f8000";

export const PDF_MAX_PLAIN_BYTES = 5_242_880;
export const PLAIN_CHUNK_BYTES = 65_536;
export const FILE_MAGIC = Buffer.from("EYADEXE1");

export function pdfObjectKey(clinicId: string, jobId: string, uploadId: string): string {
  return `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
}

export function pdfSealFieldRef(jobId: string, uploadId: string): FieldRef {
  return {
    table: "invoice_pdf_upload_attempts",
    column: "content",
    rowId: `${jobId}/${uploadId}`,
  };
}

export function maxStoredLengthFor(byteLength: number): number {
  return 8 + (Math.ceil(byteLength / PLAIN_CHUNK_BYTES) + 1) * (4 + 90_000);
}

export function makePdfBytes(length: number): Buffer {
  const prefix = Buffer.from("%PDF-1.7\n");
  if (length <= prefix.length) return prefix.subarray(0, length);
  const body = randomBytes(length - prefix.length);
  return Buffer.concat([prefix, body]);
}

export function makeKeyMaterial(versions: readonly number[]): Record<number, string> {
  const material: Record<number, string> = {};
  for (const version of versions) {
    material[version] = randomBytes(32).toString("base64");
  }
  return material;
}

export function makeRing(
  writeVersion: number,
  versions: readonly number[],
  material: Record<number, string> = makeKeyMaterial(versions),
): { cipher: FieldCipher; material: Record<number, string> } {
  const env: Record<string, string> = { MEDICAL_KEY_VERSION: String(writeVersion) };
  for (const version of versions) {
    const key = material[version];
    if (key === undefined) throw new Error(`missing key material for version ${version}`);
    env[`MEDICAL_MASTER_KEY_V${version}`] = key;
  }
  return { cipher: fieldCipherFromEnv(env), material };
}

export function makeTarget(overrides: Partial<InvoicePdfReadTarget> = {}): InvoicePdfReadTarget {
  const clinicId = overrides.clinicId ?? CLINIC_ID;
  const jobId = overrides.jobId ?? JOB_ID;
  const uploadId = overrides.uploadId ?? UPLOAD_ID;
  return {
    clinicId,
    jobId,
    uploadId,
    storageKey: overrides.storageKey ?? pdfObjectKey(clinicId, jobId, uploadId),
    cipherKeyVersion: overrides.cipherKeyVersion ?? 1,
    byteLength: overrides.byteLength ?? 64,
  };
}

export async function buildSealedObject(
  cipher: FieldCipher,
  clinicId: string,
  jobId: string,
  uploadId: string,
  plain: Uint8Array,
): Promise<{ ciphertext: Buffer; storedLength: number; plainLength: number }> {
  const signal = new AbortController().signal;
  const sealed = await SealedFile.create(cipher, clinicId, pdfSealFieldRef(jobId, uploadId));
  try {
    await sealed.append(plain, signal);
    await sealed.finish();
    const chunks: Buffer[] = [];
    for await (const chunk of sealed.ciphertext()) {
      chunks.push(Buffer.from(chunk));
    }
    return {
      ciphertext: Buffer.concat(chunks),
      storedLength: sealed.storedLength,
      plainLength: sealed.plainLength,
    };
  } finally {
    await sealed.dispose();
  }
}

function encodeRecord(envelope: string): Buffer {
  const body = Buffer.from(envelope, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

function chunkRef(ref: FieldRef, index: number): FieldRef {
  return { ...ref, rowId: `${ref.rowId}:chunk:${index}` };
}

/** Build a sealed object whose records use caller-chosen cipher instances per chunk. */
export function buildCustomRecordObject(
  ciphers: { data: FieldCipher[]; final: FieldCipher },
  clinicId: string,
  jobId: string,
  uploadId: string,
  chunks: readonly Buffer[],
): Buffer {
  const ref = pdfSealFieldRef(jobId, uploadId);
  const hash = createHash("sha256");
  const parts: Buffer[] = [FILE_MAGIC];
  let total = 0;
  chunks.forEach((body, index) => {
    const cipher = ciphers.data[index] ?? ciphers.final;
    const envelope = cipher.sealBytes(
      clinicId,
      chunkRef(ref, index),
      Buffer.concat([Buffer.from([0]), body]),
    );
    parts.push(encodeRecord(envelope));
    hash.update(body);
    total += body.length;
  });
  const final = Buffer.alloc(41);
  final[0] = 1;
  final.writeBigUInt64BE(BigInt(total), 1);
  hash.digest().copy(final, 9);
  const finalEnvelope = ciphers.final.sealBytes(clinicId, chunkRef(ref, chunks.length), final);
  parts.push(encodeRecord(finalEnvelope));
  return Buffer.concat(parts);
}

export interface TrackedSource {
  readonly source: Readable;
  readonly isDestroyed: () => boolean;
}

export function createSplitSource(
  data: Buffer,
  offsets: readonly number[],
  options?: {
    errorAtIndex?: number;
    error?: Error;
    stallAtIndex?: number;
    stall?: Promise<void>;
    onChunkRead?: (index: number) => void;
  },
): TrackedSource {
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const offset of offsets) {
    if (offset > cursor && offset < data.length) {
      parts.push(data.subarray(cursor, offset));
      cursor = offset;
    }
  }
  if (cursor < data.length || parts.length === 0) {
    parts.push(data.subarray(cursor));
  }
  let index = 0;
  let destroyed = false;
  let reading = false;
  const source = new Readable({
    read() {
      if (reading) return;
      reading = true;
      const emit = () => {
        if (destroyed) return;
        if (options?.errorAtIndex === index) {
          reading = false;
          this.destroy(options.error ?? new Error("synthetic_stream_error"));
          return;
        }
        if (index >= parts.length) {
          this.push(null);
          return;
        }
        const current = index++;
        options?.onChunkRead?.(current);
        reading = false;
        this.push(parts[current]);
      };
      if (options?.stallAtIndex === index && options.stall !== undefined) {
        void options.stall.then(emit, () => {
          reading = false;
        });
        return;
      }
      emit();
    },
    destroy(err, callback) {
      destroyed = true;
      callback(err);
    },
  });
  return { source, isDestroyed: () => destroyed || source.destroyed };
}

export function createObjectsDouble(
  responder: (key: string, signal: AbortSignal) => Promise<InvoicePdfObject> | InvoicePdfObject,
) {
  const calls: Array<{ key: string; signal: AbortSignal }> = [];
  const objects: InvoicePdfObjects = {
    async get(key, signal) {
      calls.push({ key, signal });
      return responder(key, signal);
    },
  };
  return { objects, calls };
}

export function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function withIsolatedTmpDir<T>(
  run: (dir: string, listSpools: () => Promise<string[]>) => Promise<T>,
): Promise<T> {
  const previous = process.env["TMPDIR"];
  const dir = await mkdtemp(join(tmpdir(), "eyadex-c1-reader-"));
  process.env["TMPDIR"] = dir;
  const listSpools = async () =>
    (await readdir(dir)).filter((name) => name.startsWith("eyadex-sealed-"));
  try {
    return await run(dir, listSpools);
  } finally {
    if (previous === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

export async function expectPdfRefusal(promise: Promise<unknown>): Promise<ApiError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ApiError);
  const error = caught as ApiError;
  expect(error.code).toBe("pdf_render_failed");
  expect(error.status).toBe(503);
  expect(error.details).toBeUndefined();
  expect(error.cause).toBeUndefined();
  return error;
}

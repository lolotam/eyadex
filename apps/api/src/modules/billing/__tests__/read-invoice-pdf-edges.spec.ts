import { SealedFile, type FieldRef } from "@eyadex/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  JOB_ID,
  OTHER_JOB_ID,
  OTHER_UPLOAD_ID,
  UPLOAD_ID,
  buildSealedObject,
  createDeferred,
  createObjectsDouble,
  createSplitSource,
  expectPdfRefusal,
  makePdfBytes,
  makeRing,
  makeTarget,
  withIsolatedTmpDir,
} from "./invoice-pdf-object-fixtures.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("P15 extra proofs — hook throw, abort during dispose, non-byte chunk, verify order", () => {
  it("withholds the document when aborted during delayed dispose and settles only after dispose", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const controller = new AbortController();
      const disposeStarted = createDeferred();
      const releaseDispose = createDeferred();
      const origDispose = SealedFile.prototype.dispose;
      vi.spyOn(SealedFile.prototype, "dispose").mockImplementationOnce(async function (
        this: SealedFile,
      ) {
        disposeStarted.resolve();
        await releaseDispose.promise;
        await origDispose.call(this);
      });

      let settled = false;
      const promise = readInvoicePdf(
        {
          objects: createObjectsDouble(() => ({
            source: createSplitSource(sealed.ciphertext, []).source,
            storedLength: sealed.storedLength,
          })).objects,
          cipher,
        },
        makeTarget({ byteLength: payload.length }),
        controller.signal,
      ).finally(() => {
        settled = true;
      });

      await disposeStarted.promise;
      controller.abort(new Error("aborted during dispose"));
      await Promise.resolve();
      expect(settled).toBe(false);
      releaseDispose.resolve();
      await expectPdfRefusal(promise);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("ignores a throwing onCleanupFailure hook and still rejects with fresh pdf_render_failed", async () => {
    await withIsolatedTmpDir(async () => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const origDispose = SealedFile.prototype.dispose;
      vi.spyOn(SealedFile.prototype, "dispose").mockImplementationOnce(async function (
        this: SealedFile,
      ) {
        await origDispose.call(this);
        throw new Error("simulated_dispose_error");
      });
      const onCleanupFailure = vi.fn(() => {
        throw new Error("hook_boom");
      });

      const first = await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: createSplitSource(sealed.ciphertext, []).source,
              storedLength: sealed.storedLength,
            })).objects,
            cipher,
          },
          makeTarget({ byteLength: payload.length }),
          new AbortController().signal,
          { onCleanupFailure },
        ),
      );
      expect(onCleanupFailure).toHaveBeenCalledTimes(1);
      expect(first.message).not.toContain("hook_boom");
    });
  });

  it("refuses a second pass yielding a non-Uint8Array before copying", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const setSpy = vi.spyOn(Uint8Array.prototype, "set");
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
        yield "not-bytes" as unknown as Buffer;
      });

      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: createSplitSource(sealed.ciphertext, []).source,
              storedLength: sealed.storedLength,
            })).objects,
            cipher,
          },
          makeTarget({ byteLength: payload.length }),
          new AbortController().signal,
        ),
      );
      expect(setSpy).not.toHaveBeenCalled();
      expect(await listSpools()).toEqual([]);
    });
  });

  it("awaits verify before calling plaintext and allocates exactly byteLength", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(137);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const order: string[] = [];
      const verifyStarted = createDeferred();
      const releaseVerify = createDeferred();
      const origVerify = SealedFile.prototype.verify;
      const origPlaintext = SealedFile.prototype.plaintext;
      const allocSpy = vi.spyOn(Buffer, "alloc");

      vi.spyOn(SealedFile.prototype, "verify").mockImplementationOnce(async function (
        this: SealedFile,
        sig,
      ) {
        order.push("verify:start");
        verifyStarted.resolve();
        await releaseVerify.promise;
        const size = await origVerify.call(this, sig);
        order.push("verify:end");
        return size;
      });
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* (
        this: SealedFile,
        sig,
      ) {
        order.push("plaintext:start");
        yield* origPlaintext.call(this, sig);
      });

      const promise = readInvoicePdf(
        {
          objects: createObjectsDouble(() => ({
            source: createSplitSource(sealed.ciphertext, []).source,
            storedLength: sealed.storedLength,
          })).objects,
          cipher,
        },
        makeTarget({ byteLength: payload.length }),
        new AbortController().signal,
      );

      await verifyStarted.promise;
      expect(order).toEqual(["verify:start"]);
      releaseVerify.resolve();
      const result = await promise;
      expect(result.equals(payload)).toBe(true);
      expect(order).toEqual(["verify:start", "verify:end", "plaintext:start"]);
      expect(allocSpy).toHaveBeenCalledWith(payload.length);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("preserves cipher receiver and forwards exact arguments to openBytes", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const seen: Array<{ clinicId: string; ref: FieldRef; envelope: string; sameThis: boolean }> =
        [];
      const wrappedCipher = {
        openBytes(clinicId: string, ref: FieldRef, envelope: string) {
          seen.push({ clinicId, ref, envelope, sameThis: this === wrappedCipher });
          return cipher.openBytes(clinicId, ref, envelope);
        },
      };

      const result = await readInvoicePdf(
        {
          objects: createObjectsDouble(() => ({
            source: createSplitSource(sealed.ciphertext, []).source,
            storedLength: sealed.storedLength,
          })).objects,
          cipher: wrappedCipher,
        },
        makeTarget({ byteLength: payload.length }),
        new AbortController().signal,
      );
      expect(result.equals(payload)).toBe(true);
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen.every((c) => c.sameThis && c.clinicId === CLINIC_ID)).toBe(true);
      expect(seen[0]?.ref).toEqual({
        table: "invoice_pdf_upload_attempts",
        column: "content",
        rowId: `${JOB_ID}/${UPLOAD_ID}:chunk:0`,
      });
      expect(seen[0]?.envelope.startsWith("f1.1.")).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("runs two concurrent reads with isolated spools and buffers", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const p1Bytes = makePdfBytes(100);
      const p2Bytes = makePdfBytes(200);
      const s1 = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, p1Bytes);
      const s2 = await buildSealedObject(cipher, CLINIC_ID, OTHER_JOB_ID, OTHER_UPLOAD_ID, p2Bytes);
      const gate = createDeferred();
      const src1 = createSplitSource(s1.ciphertext, [8], { stallAtIndex: 1, stall: gate.promise });
      const src2 = createSplitSource(s2.ciphertext, [8], { stallAtIndex: 1, stall: gate.promise });
      const read1 = readInvoicePdf(
        {
          objects: createObjectsDouble(() => ({
            source: src1.source,
            storedLength: s1.storedLength,
          })).objects,
          cipher,
        },
        makeTarget({ jobId: JOB_ID, uploadId: UPLOAD_ID, byteLength: p1Bytes.length }),
        new AbortController().signal,
      );
      const read2 = readInvoicePdf(
        {
          objects: createObjectsDouble(() => ({
            source: src2.source,
            storedLength: s2.storedLength,
          })).objects,
          cipher,
        },
        makeTarget({ jobId: OTHER_JOB_ID, uploadId: OTHER_UPLOAD_ID, byteLength: p2Bytes.length }),
        new AbortController().signal,
      );
      gate.resolve();
      const [b1, b2] = await Promise.all([read1, read2]);
      expect(b1).not.toBe(b2);
      expect(b1.equals(p1Bytes)).toBe(true);
      expect(b2.equals(p2Bytes)).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });
});

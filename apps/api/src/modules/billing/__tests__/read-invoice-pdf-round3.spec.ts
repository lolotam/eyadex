import { SealedFile } from "@eyadex/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  JOB_ID,
  UPLOAD_ID,
  buildSealedObject,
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

describe("P15 round 3 — full second pass, copy/dispose spies, and zeroing on throwing hook", () => {
  it("refuses a second pass yielding exact byteLength followed by an extra byte", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
        yield payload;
        yield Buffer.from([1]);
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
      expect(await listSpools()).toEqual([]);
    });
  });

  it("refuses a second pass that throws on next() after the buffer is already full", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
        yield payload;
        throw new Error("final_record_failed");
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
      expect(await listSpools()).toEqual([]);
    });
  });

  it("refuses an oversized Uint8Array chunk before calling Uint8Array.prototype.set", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const setSpy = vi.spyOn(Uint8Array.prototype, "set");
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
        yield Buffer.concat([payload, Buffer.from([0])]);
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

  it("calls dispose exactly once on success, verify failure, and plaintext failure", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);

      // Success path
      const successDispose = vi.spyOn(SealedFile.prototype, "dispose");
      const ok = await readInvoicePdf(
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
      expect(ok.equals(payload)).toBe(true);
      expect(successDispose).toHaveBeenCalledTimes(1);

      // Verify failure path
      vi.restoreAllMocks();
      const verifyDispose = vi.spyOn(SealedFile.prototype, "dispose");
      vi.spyOn(SealedFile.prototype, "verify").mockRejectedValueOnce(new Error("verify_boom"));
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
      expect(verifyDispose).toHaveBeenCalledTimes(1);

      // Plaintext failure path
      vi.restoreAllMocks();
      const plainDispose = vi.spyOn(SealedFile.prototype, "dispose");
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
        yield payload.subarray(0, 8);
        throw new Error("plain_boom");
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
      expect(plainDispose).toHaveBeenCalledTimes(1);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("zeroes the allocated buffer when dispose rejects and onCleanupFailure throws on success path", async () => {
    await withIsolatedTmpDir(async () => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(73);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const origAlloc = Buffer.alloc.bind(Buffer);
      let allocated: Buffer | undefined;
      vi.spyOn(Buffer, "alloc").mockImplementation((size, ...rest) => {
        const buf = origAlloc(size, ...rest);
        if (size === payload.length) allocated = buf;
        return buf;
      });
      const origDispose = SealedFile.prototype.dispose;
      vi.spyOn(SealedFile.prototype, "dispose").mockImplementationOnce(async function (
        this: SealedFile,
      ) {
        await origDispose.call(this);
        throw new Error("dispose_failed");
      });
      const onCleanupFailure = vi.fn(() => {
        throw new Error("hook_threw");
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
          { onCleanupFailure },
        ),
      );
      expect(onCleanupFailure).toHaveBeenCalledTimes(1);
      expect(allocated).toBeDefined();
      expect(allocated!.every((byte) => byte === 0)).toBe(true);
    });
  });
});

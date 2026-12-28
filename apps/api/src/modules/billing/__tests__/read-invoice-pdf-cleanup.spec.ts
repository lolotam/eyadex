import { rm as realRm } from "node:fs/promises";
import { SealedFile } from "@eyadex/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  JOB_ID,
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

const fsControl = vi.hoisted(() => ({ rmError: undefined as Error | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (fsControl.rmError !== undefined) throw fsControl.rmError;
      return actual.rm(...args);
    },
  };
});

afterEach(() => {
  fsControl.rmError = undefined;
  vi.restoreAllMocks();
});

describe("P15 lifecycle — store errors, aborts, and disposal ordering", () => {
  it("refuses missing object, throwing GET, and source stream error without leaking canaries", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const canary = "synthetic-secret-canary";
      const onCleanupFailure = vi.fn();

      const missing = createObjectsDouble(() => Promise.reject(new Error(`ENOENT ${canary}`)));
      const err1 = await expectPdfRefusal(
        readInvoicePdf(
          { objects: missing.objects, cipher },
          makeTarget(),
          new AbortController().signal,
          {
            onCleanupFailure,
          },
        ),
      );
      expect(err1.message).not.toContain(canary);

      const tracked = createSplitSource(Buffer.from("partial"), [3], {
        errorAtIndex: 1,
        error: new Error(`stream-boom ${canary}`),
      });
      const streamErr = createObjectsDouble(() => ({ source: tracked.source, storedLength: 64 }));
      const err2 = await expectPdfRefusal(
        readInvoicePdf(
          { objects: streamErr.objects, cipher },
          makeTarget(),
          new AbortController().signal,
          { onCleanupFailure },
        ),
      );
      expect(err2.message).not.toContain(canary);
      expect(tracked.isDestroyed()).toBe(true);
      expect(onCleanupFailure).not.toHaveBeenCalled();
      expect(await listSpools()).toEqual([]);
    });
  });

  it("destroys a body returned after abort and leaves no spool", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const controller = new AbortController();
      const tracked = createSplitSource(Buffer.from("late-body"), []);
      const receiveSpy = vi.spyOn(SealedFile, "receive");
      const double = createObjectsDouble(() => {
        controller.abort(new Error("aborted in flight"));
        return { source: tracked.source, storedLength: 9 };
      });

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget({ byteLength: 9 }),
          controller.signal,
        ),
      );
      expect(receiveSpy).not.toHaveBeenCalled();
      expect(tracked.isDestroyed()).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });

  const sourceFrom = (bytes: Buffer, storedLength: number) =>
    createObjectsDouble(() => ({ source: createSplitSource(bytes, []).source, storedLength }))
      .objects;

  it("aborts cleanly during receive, verify, and plaintext collection", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(128);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);

      // Abort during receive
      const receiveStop = new AbortController();
      const stalled = createDeferred();
      const tracked = createSplitSource(sealed.ciphertext, [8], {
        stallAtIndex: 1,
        stall: stalled.promise,
        onChunkRead: () => {
          receiveStop.abort(new Error("abort receive"));
          stalled.resolve();
        },
      });
      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: tracked.source,
              storedLength: sealed.storedLength,
            })).objects,
            cipher,
          },
          makeTarget({ byteLength: payload.length }),
          receiveStop.signal,
        ),
      );
      expect(tracked.isDestroyed()).toBe(true);

      // Abort during verify
      const verifyStop = new AbortController();
      const origVerify = SealedFile.prototype.verify;
      vi.spyOn(SealedFile.prototype, "verify").mockImplementationOnce(async function (
        this: SealedFile,
        sig,
      ) {
        const res = await origVerify.call(this, sig);
        verifyStop.abort(new Error("abort verify"));
        return res;
      });
      await expectPdfRefusal(
        readInvoicePdf(
          { objects: sourceFrom(sealed.ciphertext, sealed.storedLength), cipher },
          makeTarget({ byteLength: payload.length }),
          verifyStop.signal,
        ),
      );

      // Abort during plaintext collection
      const collectStop = new AbortController();
      const origPlain = SealedFile.prototype.plaintext;
      vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* (
        this: SealedFile,
        sig,
      ) {
        for await (const chunk of origPlain.call(this, sig)) {
          collectStop.abort(new Error("abort collect"));
          yield chunk;
        }
      });
      await expectPdfRefusal(
        readInvoicePdf(
          { objects: sourceFrom(sealed.ciphertext, sealed.storedLength), cipher },
          makeTarget({ byteLength: payload.length }),
          collectStop.signal,
        ),
      );
      expect(await listSpools()).toEqual([]);
    });
  });

  it("waits for delayed dispose on success before settling", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const gate = createDeferred();
      const disposeStarted = createDeferred();
      const origDispose = SealedFile.prototype.dispose;
      vi.spyOn(SealedFile.prototype, "dispose").mockImplementationOnce(async function (
        this: SealedFile,
      ) {
        disposeStarted.resolve();
        await gate.promise;
        await origDispose.call(this);
      });

      let settled = false;
      const promise = readInvoicePdf(
        { objects: sourceFrom(sealed.ciphertext, sealed.storedLength), cipher },
        makeTarget({ byteLength: payload.length }),
        new AbortController().signal,
      ).then((buf) => {
        settled = true;
        return buf;
      });

      await disposeStarted.promise;
      expect(settled).toBe(false);
      gate.resolve();
      const result = await promise;
      expect(result.equals(payload)).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });
});

describe("P15 signal — onCleanupFailure fires once on cleanup failure only", () => {
  const sourceFrom = (bytes: Buffer, storedLength: number) =>
    createObjectsDouble(() => ({ source: createSplitSource(bytes, []).source, storedLength }))
      .objects;

  it("calls onCleanupFailure once and overrides success when dispose rejects", async () => {
    await withIsolatedTmpDir(async () => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const origDispose = SealedFile.prototype.dispose;
      vi.spyOn(SealedFile.prototype, "dispose").mockImplementationOnce(async function (
        this: SealedFile,
      ) {
        await origDispose.call(this);
        throw new Error("simulated_dispose_rejection");
      });
      const onCleanupFailure = vi.fn();

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: sourceFrom(sealed.ciphertext, sealed.storedLength), cipher },
          makeTarget({ byteLength: payload.length }),
          new AbortController().signal,
          { onCleanupFailure },
        ),
      );
      expect(onCleanupFailure).toHaveBeenCalledTimes(1);
    });
  });

  it("calls onCleanupFailure once when receive fails and its internal dispose fails", async () => {
    await withIsolatedTmpDir(async (dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const onCleanupFailure = vi.fn();
      fsControl.rmError = new Error("simulated_rm_failure");

      const first = await expectPdfRefusal(
        readInvoicePdf(
          { objects: sourceFrom(Buffer.from("short"), 99), cipher },
          makeTarget({ byteLength: 64 }),
          new AbortController().signal,
          { onCleanupFailure },
        ),
      );
      expect(onCleanupFailure).toHaveBeenCalledTimes(1);

      fsControl.rmError = undefined;
      const second = await expectPdfRefusal(
        readInvoicePdf(
          { objects: sourceFrom(Buffer.from("short"), 99), cipher },
          makeTarget({ byteLength: 64 }),
          new AbortController().signal,
        ),
      );
      expect(first).not.toBe(second);

      // Clean up the spool left intentionally by the simulated rm failure.
      for (const name of await listSpools()) {
        await realRm(`${dir}/${name}`, { recursive: true, force: true });
      }
    });
  });
});

import { SealedFile } from "@eyadex/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  JOB_ID,
  OTHER_CLINIC_ID,
  OTHER_JOB_ID,
  OTHER_UPLOAD_ID,
  PLAIN_CHUNK_BYTES,
  UPLOAD_ID,
  buildCustomRecordObject,
  buildSealedObject,
  createObjectsDouble,
  createSplitSource,
  expectPdfRefusal,
  makeKeyMaterial,
  makePdfBytes,
  makeRing,
  makeTarget,
  maxStoredLengthFor,
  withIsolatedTmpDir,
} from "./invoice-pdf-object-fixtures.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("P15 preflight — cross-identity ciphertext fails authentication", () => {
  it.each([
    ["clinic", OTHER_CLINIC_ID, JOB_ID, UPLOAD_ID],
    ["job", CLINIC_ID, OTHER_JOB_ID, UPLOAD_ID],
    ["upload", CLINIC_ID, JOB_ID, OTHER_UPLOAD_ID],
  ])("refuses valid target with mismatched %s ciphertext after one GET", async (_f, c, j, u) => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(128);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const tracked = createSplitSource(sealed.ciphertext, []);
      const double = createObjectsDouble(() => ({
        source: tracked.source,
        storedLength: sealed.storedLength,
      }));
      const onCleanupFailure = vi.fn();

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget({ clinicId: c, jobId: j, uploadId: u, byteLength: payload.length }),
          new AbortController().signal,
          { onCleanupFailure },
        ),
      );
      expect(double.calls).toHaveLength(1);
      expect(tracked.isDestroyed()).toBe(true);
      expect(onCleanupFailure).not.toHaveBeenCalled();
      expect(await listSpools()).toEqual([]);
    });
  });
});

describe("P15 bounds — storedLength validation before spooling", () => {
  it.each([
    ["missing", undefined],
    ["string", "123" as unknown as number],
    ["null", null as unknown as number],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["fractional", 10.5],
    ["zero", 0],
    ["negative", -1],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["cap plus one", maxStoredLengthFor(128) + 1],
  ])("rejects invalid storedLength (%s) before SealedFile.receive", async (_label, badLength) => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const receiveSpy = vi.spyOn(SealedFile, "receive");
      const tracked = createSplitSource(Buffer.from("synthetic"), []);
      const double = createObjectsDouble(() => ({
        source: tracked.source,
        storedLength: badLength as number,
      }));

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget({ byteLength: 128 }),
          new AbortController().signal,
        ),
      );
      expect(receiveSpy).not.toHaveBeenCalled();
      expect(tracked.isDestroyed()).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("allows the exact maxStored cap to reach receive and rejects mismatched real count", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const receiveSpy = vi.spyOn(SealedFile, "receive");
      const cap = maxStoredLengthFor(payload.length);

      for (const claimed of [cap, sealed.storedLength - 1, sealed.storedLength + 1]) {
        const tracked = createSplitSource(sealed.ciphertext, []);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: claimed,
        }));
        await expectPdfRefusal(
          readInvoicePdf(
            { objects: double.objects, cipher },
            makeTarget({ byteLength: payload.length }),
            new AbortController().signal,
          ),
        );
        expect(tracked.isDestroyed()).toBe(true);
      }
      expect(receiveSpy).toHaveBeenCalledTimes(3);
      expect(await listSpools()).toEqual([]);
    });
  });
});

describe("P15 binding — key ring and per-record version checks", () => {
  it("refuses wrong ring, absent version, and mismatched ledger version", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const material = makeKeyMaterial([1, 2]);
      const v1 = makeRing(1, [1], material);
      const both = makeRing(2, [1, 2], material);
      const wrongRing = makeRing(1, [1]);
      const v2Only = makeRing(2, [2], material);
      const payload = makePdfBytes(128);
      const sealed = await buildSealedObject(v1.cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);

      for (const [readerCipher, targetVersion] of [
        [wrongRing.cipher, 1],
        [v2Only.cipher, 1],
        [both.cipher, 2],
      ] as const) {
        const tracked = createSplitSource(sealed.ciphertext, []);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: sealed.storedLength,
        }));
        await expectPdfRefusal(
          readInvoicePdf(
            { objects: double.objects, cipher: readerCipher },
            makeTarget({ cipherKeyVersion: targetVersion, byteLength: payload.length }),
            new AbortController().signal,
          ),
        );
        expect(tracked.isDestroyed()).toBe(true);
      }
      expect(await listSpools()).toEqual([]);
    });
  });

  it.each(["later-data-chunk", "final-record"] as const)(
    "refuses a mixed-version object where the %s uses another key version",
    async (mismatch) => {
      await withIsolatedTmpDir(async (_dir, listSpools) => {
        const material = makeKeyMaterial([1, 2]);
        const v1 = makeRing(1, [1], material);
        const v2 = makeRing(2, [1, 2], material);
        const chunk1 = makePdfBytes(PLAIN_CHUNK_BYTES);
        const chunk2 = Buffer.from("second-synthetic-chunk");
        const bytes = buildCustomRecordObject(
          mismatch === "later-data-chunk"
            ? { data: [v1.cipher, v2.cipher], final: v1.cipher }
            : { data: [v1.cipher, v1.cipher], final: v2.cipher },
          CLINIC_ID,
          JOB_ID,
          UPLOAD_ID,
          [chunk1, chunk2],
        );
        const tracked = createSplitSource(bytes, []);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: bytes.length,
        }));

        await expectPdfRefusal(
          readInvoicePdf(
            { objects: double.objects, cipher: v2.cipher },
            makeTarget({ cipherKeyVersion: 1, byteLength: chunk1.length + chunk2.length }),
            new AbortController().signal,
          ),
        );
        expect(tracked.isDestroyed()).toBe(true);
        expect(await listSpools()).toEqual([]);
      });
    },
  );
});

describe("P15 integrity — corruption, prefix, and second-pass anomalies", () => {
  it("refuses bad magic, altered ciphertext, truncated, trailing bytes, missing final, and non-PDF", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(256);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);

      const badMagic = Buffer.from(sealed.ciphertext);
      badMagic[0] = badMagic[0]! ^ 0xff;
      const altered = Buffer.from(sealed.ciphertext);
      altered[altered.length - 2] = altered[altered.length - 2]! ^ 0x01;
      const truncated = sealed.ciphertext.subarray(0, sealed.ciphertext.length - 4);
      const trailing = Buffer.concat([sealed.ciphertext, Buffer.from([0])]);
      const firstLen = sealed.ciphertext.readUInt32BE(8);
      const missingFinal = sealed.ciphertext.subarray(0, 12 + firstLen);

      const nonPdfPlain = Buffer.from("NOTPDF-synthetic");
      const nonPdf = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, nonPdfPlain);
      const wrongCasePlain = Buffer.from("%pdf-1.7");
      const wrongCase = await buildSealedObject(
        cipher,
        CLINIC_ID,
        JOB_ID,
        UPLOAD_ID,
        wrongCasePlain,
      );

      for (const [bytes, byteLength] of [
        [badMagic, payload.length],
        [altered, payload.length],
        [truncated, payload.length],
        [trailing, payload.length],
        [missingFinal, payload.length],
        [nonPdf.ciphertext, nonPdfPlain.length],
        [wrongCase.ciphertext, wrongCasePlain.length],
      ] as const) {
        const tracked = createSplitSource(bytes, []);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: bytes.length,
        }));
        await expectPdfRefusal(
          readInvoicePdf(
            { objects: double.objects, cipher },
            makeTarget({ byteLength }),
            new AbortController().signal,
          ),
        );
        expect(tracked.isDestroyed()).toBe(true);
      }
      expect(await listSpools()).toEqual([]);
    });
  });

  it("refuses a wrong verified size, short, long, or throwing second pass", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);

      const cases: Array<() => void> = [
        () => vi.spyOn(SealedFile.prototype, "verify").mockResolvedValueOnce(payload.length + 1),
        () =>
          vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
            yield payload.subarray(0, 10);
          }),
        () =>
          vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
            yield Buffer.concat([payload, Buffer.from([1])]);
          }),
        () =>
          vi.spyOn(SealedFile.prototype, "plaintext").mockImplementationOnce(async function* () {
            yield payload.subarray(0, 8);
            throw new Error("second_pass_boom");
          }),
      ];

      for (const setupSpy of cases) {
        vi.restoreAllMocks();
        setupSpy();
        const tracked = createSplitSource(sealed.ciphertext, []);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: sealed.storedLength,
        }));
        await expectPdfRefusal(
          readInvoicePdf(
            { objects: double.objects, cipher },
            makeTarget({ byteLength: payload.length }),
            new AbortController().signal,
          ),
        );
        expect(tracked.isDestroyed()).toBe(true);
      }
      expect(await listSpools()).toEqual([]);
    });
  });
});

import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { SealedFile } from "@eyadex/secrets";
import { describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  JOB_ID,
  PDF_MAX_PLAIN_BYTES,
  UPLOAD_ID,
  buildSealedObject,
  createObjectsDouble,
  createSplitSource,
  expectPdfRefusal,
  makeKeyMaterial,
  makePdfBytes,
  makeRing,
  makeTarget,
  pdfObjectKey,
  pdfSealFieldRef,
  withIsolatedTmpDir,
} from "./invoice-pdf-object-fixtures.ts";

describe("P14 interop — real SealedFile writer to API reader", () => {
  it.each([
    ["version 1 with v1-only ring", 1, [1], 1],
    ["version 1 with rotated v2 ring", 1, [1, 2], 2],
    ["version 2 with rotated v2 ring", 2, [1, 2], 2],
  ])(
    "reads an object sealed under %s with exact key and signal",
    async (_label, sealVersion, readerVersions, readerWriteVersion) => {
      await withIsolatedTmpDir(async (_dir, listSpools) => {
        const material = makeKeyMaterial([1, 2]);
        const writer = makeRing(sealVersion, [sealVersion], material);
        const reader = makeRing(readerWriteVersion, readerVersions, material);
        const payload = makePdfBytes(1024);
        const sealed = await buildSealedObject(
          writer.cipher,
          CLINIC_ID,
          JOB_ID,
          UPLOAD_ID,
          payload,
        );
        const tracked = createSplitSource(sealed.ciphertext, [1, 7, 13, 128, 512]);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: sealed.storedLength,
        }));
        const signal = new AbortController().signal;
        const onCleanupFailure = vi.fn();

        const result = await readInvoicePdf(
          { objects: double.objects, cipher: reader.cipher },
          makeTarget({ cipherKeyVersion: sealVersion, byteLength: payload.length }),
          signal,
          { onCleanupFailure },
        );

        expect(double.calls).toHaveLength(1);
        expect(double.calls[0]?.key).toBe(pdfObjectKey(CLINIC_ID, JOB_ID, UPLOAD_ID));
        expect(double.calls[0]?.signal).toBe(signal);
        expect(Buffer.isBuffer(result)).toBe(true);
        expect(result.equals(payload)).toBe(true);
        expect(tracked.isDestroyed()).toBe(true);
        expect(onCleanupFailure).not.toHaveBeenCalled();
        expect(await listSpools()).toEqual([]);
      });
    },
  );

  it.each([65_535, 65_536, 65_537, PDF_MAX_PLAIN_BYTES])(
    "round-trips %i plaintext bytes with split transport and cleans up",
    async (size) => {
      await withIsolatedTmpDir(async (_dir, listSpools) => {
        const { cipher } = makeRing(1, [1]);
        const payload = makePdfBytes(size);
        const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
        const offsets = [
          3,
          8,
          12,
          Math.floor(sealed.ciphertext.length / 2),
          sealed.ciphertext.length - 1,
        ];
        const tracked = createSplitSource(sealed.ciphertext, offsets);
        const double = createObjectsDouble(() => ({
          source: tracked.source,
          storedLength: sealed.storedLength,
        }));

        const result = await readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget({ byteLength: size }),
          new AbortController().signal,
        );

        expect(double.calls).toHaveLength(1);
        expect(result.length).toBe(size);
        expect(result.equals(payload)).toBe(true);
        expect(tracked.isDestroyed()).toBe(true);
        expect(await listSpools()).toEqual([]);
      });
    },
  );
});

describe("P14 edges — 1-byte round-trip, max+1, and larger payload under in-range claim", () => {
  it("round-trips a 1-byte sealed object in the package while the reader refuses non-PDF bytes", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const oneByte = randomBytes(1);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, oneByte);

      const signal = new AbortController().signal;
      const received = await SealedFile.receive(
        Readable.from([sealed.ciphertext]),
        cipher,
        CLINIC_ID,
        pdfSealFieldRef(JOB_ID, UPLOAD_ID),
        signal,
        sealed.storedLength,
      );
      try {
        expect(await received.verify(signal)).toBe(1);
        const out: Buffer[] = [];
        for await (const chunk of received.plaintext(signal)) out.push(chunk);
        expect(Buffer.concat(out).equals(oneByte)).toBe(true);
      } finally {
        await received.dispose();
      }

      const tracked = createSplitSource(sealed.ciphertext, []);
      const double = createObjectsDouble(() => ({
        source: tracked.source,
        storedLength: sealed.storedLength,
      }));
      await expectPdfRefusal(
        readInvoicePdf({ objects: double.objects, cipher }, makeTarget({ byteLength: 1 }), signal),
      );
      expect(double.calls).toHaveLength(1);
      expect(tracked.isDestroyed()).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("refuses a 5,242,881-byte target before GET", async () => {
    const { cipher } = makeRing(1, [1]);
    const double = createObjectsDouble(() => {
      throw new Error("must not be called");
    });
    await expectPdfRefusal(
      readInvoicePdf(
        { objects: double.objects, cipher },
        makeTarget({ byteLength: PDF_MAX_PLAIN_BYTES + 1 }),
        new AbortController().signal,
      ),
    );
    expect(double.calls).toHaveLength(0);
  });

  it("refuses a larger authenticated payload when the target claims a smaller in-range length", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const actualPayload = makePdfBytes(65_537);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, actualPayload);
      const tracked = createSplitSource(sealed.ciphertext, []);
      const double = createObjectsDouble(() => ({
        source: tracked.source,
        storedLength: sealed.storedLength,
      }));

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget({ byteLength: 65_536 }),
          new AbortController().signal,
        ),
      );
      expect(tracked.isDestroyed()).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });
});

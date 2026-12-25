import { Readable } from "node:stream";
import { SealedFile } from "@eyadex/secrets";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  FILE_MAGIC,
  JOB_ID,
  PLAIN_CHUNK_BYTES,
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

afterEach(() => {
  vi.restoreAllMocks();
});

function splitRecords(sealed: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let offset = FILE_MAGIC.length;
  while (offset < sealed.length) {
    const length = sealed.readUInt32BE(offset);
    records.push(sealed.subarray(offset, offset + 4 + length));
    offset += 4 + length;
  }
  return records;
}

describe("P15 extra proofs — teardown, non-Readable, arguments, versions, and chunks", () => {
  it("handles a source whose destroy calls back with an error before and after receive", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const makeErroringSource = (data: Buffer) => {
        let pushed = false;
        return new Readable({
          autoDestroy: false,
          read() {
            if (!pushed) {
              pushed = true;
              this.push(data);
              this.push(null);
            }
          },
          destroy(_err, cb) {
            cb(new Error("teardown_boom"));
          },
        });
      };

      // Before receive (invalid storedLength)
      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: makeErroringSource(Buffer.from("x")),
              storedLength: 0,
            })).objects,
            cipher,
          },
          makeTarget({ byteLength: 64 }),
          new AbortController().signal,
        ),
      );

      // Before receive (abort returned from get)
      const stopped = new AbortController();
      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => {
              stopped.abort(new Error("stop"));
              return { source: makeErroringSource(Buffer.from("x")), storedLength: 64 };
            }).objects,
            cipher,
          },
          makeTarget({ byteLength: 64 }),
          stopped.signal,
        ),
      );

      // After receive (on success)
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const result = await readInvoicePdf(
        {
          objects: createObjectsDouble(() => ({
            source: makeErroringSource(sealed.ciphertext),
            storedLength: sealed.storedLength,
          })).objects,
          cipher,
        },
        makeTarget({ byteLength: payload.length }),
        new AbortController().signal,
      );
      expect(result.equals(payload)).toBe(true);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("refuses non-object get results and non-Readable sources, calling destroy if present", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      for (const bad of [null, undefined, "not-an-object", 42]) {
        await expectPdfRefusal(
          readInvoicePdf(
            {
              objects: createObjectsDouble(() => bad as never).objects,
              cipher,
            },
            makeTarget({ byteLength: 64 }),
            new AbortController().signal,
          ),
        );
      }
      const destroy = vi.fn();
      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: { destroy } as unknown as Readable,
              storedLength: 64,
            })).objects,
            cipher,
          },
          makeTarget({ byteLength: 64 }),
          new AbortController().signal,
        ),
      );
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("passes exact arguments and a read-only cipher to SealedFile.receive once", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const payload = makePdfBytes(64);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const receiveSpy = vi.spyOn(SealedFile, "receive");
      const signal = new AbortController().signal;
      const double = createObjectsDouble(() => ({
        source: createSplitSource(sealed.ciphertext, []).source,
        storedLength: sealed.storedLength,
      }));

      const result = await readInvoicePdf(
        { objects: double.objects, cipher },
        makeTarget({ byteLength: payload.length }),
        signal,
      );
      expect(result.equals(payload)).toBe(true);
      expect(double.calls).toHaveLength(1);
      expect(double.calls[0]?.key).toBe(pdfObjectKey(CLINIC_ID, JOB_ID, UPLOAD_ID));
      expect(double.calls[0]?.signal).toBe(signal);

      expect(receiveSpy).toHaveBeenCalledTimes(1);
      const [, passedCipher, passedClinic, passedRef, passedSignal, passedStored] =
        receiveSpy.mock.calls[0]!;
      expect(passedClinic).toBe(CLINIC_ID);
      expect(passedRef).toEqual(pdfSealFieldRef(JOB_ID, UPLOAD_ID));
      expect(passedSignal).toBe(signal);
      expect(passedStored).toBe(sealed.storedLength);
      expect(() =>
        passedCipher.sealBytes(CLINIC_ID, pdfSealFieldRef(JOB_ID, UPLOAD_ID), Buffer.from("x")),
      ).toThrow();
      expect(await listSpools()).toEqual([]);
    });
  });

  it("distinguishes sealing version 1 from 10 in both directions when both are loaded", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const material = makeKeyMaterial([1, 10]);
      const v1 = makeRing(1, [1, 10], material);
      const v10 = makeRing(10, [1, 10], material);
      const payload = makePdfBytes(64);
      const sealed1 = await buildSealedObject(v1.cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);
      const sealed10 = await buildSealedObject(v10.cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, payload);

      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: createSplitSource(sealed10.ciphertext, []).source,
              storedLength: sealed10.storedLength,
            })).objects,
            cipher: v1.cipher,
          },
          makeTarget({ cipherKeyVersion: 1, byteLength: payload.length }),
          new AbortController().signal,
        ),
      );
      await expectPdfRefusal(
        readInvoicePdf(
          {
            objects: createObjectsDouble(() => ({
              source: createSplitSource(sealed1.ciphertext, []).source,
              storedLength: sealed1.storedLength,
            })).objects,
            cipher: v10.cipher,
          },
          makeTarget({ cipherKeyVersion: 10, byteLength: payload.length }),
          new AbortController().signal,
        ),
      );
      expect(await listSpools()).toEqual([]);
    });
  });

  it("refuses altered, dropped, or swapped later data chunks and multi-chunk non-PDFs", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const multi = makePdfBytes(PLAIN_CHUNK_BYTES + 128);
      const sealed = await buildSealedObject(cipher, CLINIC_ID, JOB_ID, UPLOAD_ID, multi);
      const [rec0, rec1, recFinal] = splitRecords(sealed.ciphertext);

      const alteredRec1 = Buffer.from(rec1!);
      alteredRec1[alteredRec1.length - 2] = alteredRec1[alteredRec1.length - 2]! ^ 0x01;
      const altered = Buffer.concat([FILE_MAGIC, rec0!, alteredRec1, recFinal!]);
      const dropped = Buffer.concat([FILE_MAGIC, rec0!, recFinal!]);
      const swapped = Buffer.concat([FILE_MAGIC, rec1!, rec0!, recFinal!]);

      const nonPdfMulti = Buffer.alloc(PLAIN_CHUNK_BYTES + 128, 0x41);
      const sealedNonPdf = await buildSealedObject(
        cipher,
        CLINIC_ID,
        JOB_ID,
        UPLOAD_ID,
        nonPdfMulti,
      );

      for (const [bytes, byteLength] of [
        [altered, multi.length],
        [dropped, multi.length],
        [swapped, multi.length],
        [sealedNonPdf.ciphertext, nonPdfMulti.length],
      ] as const) {
        await expectPdfRefusal(
          readInvoicePdf(
            {
              objects: createObjectsDouble(() => ({
                source: createSplitSource(bytes, []).source,
                storedLength: bytes.length,
              })).objects,
              cipher,
            },
            makeTarget({ byteLength }),
            new AbortController().signal,
          ),
        );
      }
      expect(await listSpools()).toEqual([]);
    });
  });
});

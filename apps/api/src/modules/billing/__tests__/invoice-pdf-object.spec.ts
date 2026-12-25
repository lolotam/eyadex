import { describe, expect, it, vi } from "vitest";

import { readInvoicePdf } from "../use-cases/download-invoice-pdf/read-invoice-pdf.ts";
import {
  CLINIC_ID,
  JOB_ID,
  PDF_MAX_PLAIN_BYTES,
  UPLOAD_ID,
  createObjectsDouble,
  expectPdfRefusal,
  makeRing,
  makeTarget,
  maxStoredLengthFor,
  pdfObjectKey,
  withIsolatedTmpDir,
} from "./invoice-pdf-object-fixtures.ts";

describe("P15 preflight — invalid inputs and pre-aborted signal refuse before GET", () => {
  it("refuses a pre-aborted signal with zero GET calls and zero spools", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const double = createObjectsDouble(() => {
        throw new Error("must not be called");
      });
      const onCleanupFailure = vi.fn();
      const controller = new AbortController();
      controller.abort(new Error("already aborted"));

      await expectPdfRefusal(
        readInvoicePdf({ objects: double.objects, cipher }, makeTarget(), controller.signal, {
          onCleanupFailure,
        }),
      );
      expect(double.calls).toHaveLength(0);
      expect(onCleanupFailure).not.toHaveBeenCalled();
      expect(await listSpools()).toEqual([]);
    });
  });

  it.each([
    ["clinicId not a uuid", { clinicId: "not-a-uuid" }],
    ["clinicId uppercase", { clinicId: CLINIC_ID.toUpperCase() }],
    ["clinicId with leading space", { clinicId: ` ${CLINIC_ID}` }],
    ["clinicId with trailing space", { clinicId: `${CLINIC_ID} ` }],
    ["clinicId short", { clinicId: CLINIC_ID.slice(0, 35) }],
    ["jobId not a uuid", { jobId: "not-a-uuid" }],
    ["jobId uppercase", { jobId: JOB_ID.toUpperCase() }],
    ["jobId url-encoded", { jobId: encodeURIComponent(JOB_ID).replace(/-/g, "%2d") }],
    ["uploadId not a uuid", { uploadId: "not-a-uuid" }],
    ["uploadId uppercase", { uploadId: UPLOAD_ID.toUpperCase() }],
    ["uploadId trailing char", { uploadId: `${UPLOAD_ID}x` }],
  ])("refuses malformed identifier (%s) before GET", async (_label, override) => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const double = createObjectsDouble(() => {
        throw new Error("must not be called");
      });
      const merged = { ...makeTarget(), ...override };
      const target = {
        ...merged,
        storageKey: pdfObjectKey(merged.clinicId, merged.jobId, merged.uploadId),
      };

      await expectPdfRefusal(
        readInvoicePdf({ objects: double.objects, cipher }, target, new AbortController().signal),
      );
      expect(double.calls).toHaveLength(0);
      expect(await listSpools()).toEqual([]);
    });
  });

  it.each([
    ["wrong prefix", `other/${CLINIC_ID}/invoice-pdfs/${JOB_ID}/${UPLOAD_ID}`],
    ["trailing slash", `${pdfObjectKey(CLINIC_ID, JOB_ID, UPLOAD_ID)}/`],
    ["double slash", `clinic/${CLINIC_ID}/invoice-pdfs//${JOB_ID}/${UPLOAD_ID}`],
    ["path traversal", `clinic/${CLINIC_ID}/invoice-pdfs/${JOB_ID}/../${UPLOAD_ID}`],
    ["query suffix", `${pdfObjectKey(CLINIC_ID, JOB_ID, UPLOAD_ID)}?v=1`],
    ["mismatched upload", pdfObjectKey(CLINIC_ID, JOB_ID, "0192f3a3-8d4e-9f60-ab32-4c5d6e7f8099")],
    ["mismatched job", pdfObjectKey(CLINIC_ID, "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f99", UPLOAD_ID)],
    ["mismatched clinic", pdfObjectKey("0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e99", JOB_ID, UPLOAD_ID)],
  ])("refuses wrong storageKey (%s) before GET", async (_label, storageKey) => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const double = createObjectsDouble(() => {
        throw new Error("must not be called");
      });

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget({ storageKey }),
          new AbortController().signal,
        ),
      );
      expect(double.calls).toHaveLength(0);
      expect(await listSpools()).toEqual([]);
    });
  });

  it.each([
    ["cipherKeyVersion 0", { cipherKeyVersion: 0 }],
    ["cipherKeyVersion negative", { cipherKeyVersion: -1 }],
    ["cipherKeyVersion fractional", { cipherKeyVersion: 1.5 }],
    ["cipherKeyVersion NaN", { cipherKeyVersion: Number.NaN }],
    ["cipherKeyVersion Infinity", { cipherKeyVersion: Number.POSITIVE_INFINITY }],
    ["cipherKeyVersion unsafe", { cipherKeyVersion: Number.MAX_SAFE_INTEGER + 1 }],
    ["byteLength 0", { byteLength: 0 }],
    ["byteLength negative", { byteLength: -1 }],
    ["byteLength fractional", { byteLength: 10.5 }],
    ["byteLength NaN", { byteLength: Number.NaN }],
    ["byteLength Infinity", { byteLength: Number.POSITIVE_INFINITY }],
    ["byteLength over limit", { byteLength: PDF_MAX_PLAIN_BYTES + 1 }],
    ["byteLength unsafe", { byteLength: Number.MAX_SAFE_INTEGER + 1 }],
  ])("refuses invalid version or byteLength (%s) before GET", async (_label, override) => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const { cipher } = makeRing(1, [1]);
      const double = createObjectsDouble(() => {
        throw new Error("must not be called");
      });

      await expectPdfRefusal(
        readInvoicePdf(
          { objects: double.objects, cipher },
          makeTarget(override),
          new AbortController().signal,
        ),
      );
      expect(double.calls).toHaveLength(0);
      expect(await listSpools()).toEqual([]);
    });
  });

  it("matches the frozen maxStored formula at chunk boundaries", () => {
    expect(maxStoredLengthFor(65_536)).toBe(180_016);
    expect(maxStoredLengthFor(65_537)).toBe(270_020);
    expect(maxStoredLengthFor(PDF_MAX_PLAIN_BYTES)).toBe(7_290_332);
  });
});

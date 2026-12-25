import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { PDF_LOGO_MAX_BYTES, isPdfLogoBytes, isPdfLogoKey, pdfLogoType } from "./pdf-logo.ts";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff]);
const CLINIC = "0192f3a1-6b2c-7d4e-8f10-2a3b4c5d6e7f";
const LOGO_ID = "0192f3a2-7c3d-8e5f-9a21-3b4c5d6e7f80";

describe("pdf logo domain", () => {
  it("pins PDF_LOGO_MAX_BYTES to 1 MiB", () => {
    expect(PDF_LOGO_MAX_BYTES).toBe(1_048_576);
  });

  it("accepts only canonical lowercase clinic/<clinicId>/logo/<uuid> keys", () => {
    const valid = `clinic/${CLINIC}/logo/${LOGO_ID}`;
    expect(isPdfLogoKey(CLINIC, valid)).toBe(true);
    expect(isPdfLogoKey(randomUUID(), valid)).toBe(false);
    expect(
      isPdfLogoKey(CLINIC.toUpperCase(), `clinic/${CLINIC.toUpperCase()}/logo/${LOGO_ID}`),
    ).toBe(false);
    expect(isPdfLogoKey(CLINIC, `clinic/${CLINIC}/logo/${LOGO_ID.toUpperCase()}`)).toBe(false);
    expect(isPdfLogoKey(CLINIC, `clinic/${CLINIC}/logo/${LOGO_ID}/extra`)).toBe(false);
    expect(isPdfLogoKey(CLINIC, `clinic/${CLINIC}/logo/../${LOGO_ID}`)).toBe(false);
    expect(isPdfLogoKey(CLINIC, `clinic/${CLINIC}/${LOGO_ID}`)).toBe(false);
    expect(isPdfLogoKey(CLINIC, `clinic/${CLINIC}/attachments/${LOGO_ID}`)).toBe(false);
    expect(isPdfLogoKey(CLINIC, "")).toBe(false);
  });

  it("detects PNG and JPEG signatures and rejects others", () => {
    expect(pdfLogoType(PNG_SIG)).toBe("image/png");
    expect(pdfLogoType(JPEG_SIG)).toBe("image/jpeg");
    expect(pdfLogoType(PNG_SIG.subarray(0, 7))).toBeNull();
    expect(pdfLogoType(JPEG_SIG.subarray(0, 2))).toBeNull();
    expect(pdfLogoType(Buffer.from("GIF89a"))).toBeNull();
    expect(pdfLogoType(new Uint8Array(0))).toBeNull();
  });

  it("validates byte bounds at empty, exact 1 MiB and one byte over", () => {
    expect(isPdfLogoBytes(new Uint8Array(0))).toBe(false);
    expect(isPdfLogoBytes(Buffer.from("not-an-image"))).toBe(false);

    const exactPng = Buffer.alloc(PDF_LOGO_MAX_BYTES, 0);
    PNG_SIG.copy(exactPng);
    expect(isPdfLogoBytes(exactPng)).toBe(true);

    const overPng = Buffer.alloc(PDF_LOGO_MAX_BYTES + 1, 0);
    PNG_SIG.copy(overPng);
    expect(isPdfLogoBytes(overPng)).toBe(false);

    const jpeg = Buffer.alloc(16, 0);
    JPEG_SIG.copy(jpeg);
    expect(isPdfLogoBytes(jpeg)).toBe(true);
  });
});

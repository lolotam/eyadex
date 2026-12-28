import { describe, expect, it } from "vitest";
import {
  FINANCE_F2_ERROR_CODES,
  FINANCE_F3_ERROR_CODES,
  apiErrorCodeSchema,
  apiErrorEnvelopeSchema,
  webErrorCodeSchema,
} from "../common.ts";

const NEW_CODES = ["pdf_pending", "pdf_request_required"] as const;

const SUPPLIED_DETAILS = [
  undefined,
  null,
  { reason: "synthetic" },
  [{ path: ["invoiceId"], code: "invalid_string" }],
  { code: "pdf_unavailable" },
] as const;

describe("P13 contracts — invoice PDF typed error codes", () => {
  it.each(NEW_CODES)("includes %s in apiErrorCodeSchema and webErrorCodeSchema", (code) => {
    expect(apiErrorCodeSchema.safeParse(code).success).toBe(true);
    expect(webErrorCodeSchema.safeParse(code).success).toBe(true);
  });

  it("places pdf_pending and pdf_request_required beside pdf_busy and pdf_render_failed", () => {
    const apiOptions = apiErrorCodeSchema.options;
    const webOptions = webErrorCodeSchema.options;
    expect(apiOptions.filter((code) => code === "pdf_pending")).toHaveLength(1);
    expect(apiOptions.filter((code) => code === "pdf_request_required")).toHaveLength(1);
    expect(webOptions.filter((code) => code === "pdf_pending")).toHaveLength(1);
    expect(webOptions.filter((code) => code === "pdf_request_required")).toHaveLength(1);
  });

  it.each(NEW_CODES)(
    "accepts %s in apiErrorEnvelopeSchema with absent or supplied details",
    (code) => {
      for (const details of SUPPLIED_DETAILS) {
        const envelope = {
          code,
          message_ar: "رسالة عربية تجريبية",
          message_en: "Synthetic English message",
          ...(details === undefined ? {} : { details }),
        };
        const parsed = apiErrorEnvelopeSchema.safeParse(envelope);
        expect(parsed.success).toBe(true);
      }
    },
  );
});

describe("P13 controls — existing error catalogue boundaries", () => {
  it("never registers pdf_unavailable as a top-level API or web error code", () => {
    expect(apiErrorCodeSchema.safeParse("pdf_unavailable").success).toBe(false);
    expect(webErrorCodeSchema.safeParse("pdf_unavailable").success).toBe(false);
  });

  it("keeps pdf_busy, pdf_render_failed, F2, F3 and unknown intact", () => {
    for (const code of [
      "pdf_busy",
      "pdf_render_failed",
      "unknown",
      ...FINANCE_F2_ERROR_CODES,
      ...FINANCE_F3_ERROR_CODES,
    ]) {
      expect(apiErrorCodeSchema.safeParse(code).success).toBe(true);
      expect(webErrorCodeSchema.safeParse(code).success).toBe(true);
    }
  });

  it("does not add pdf_pending or pdf_request_required to F2 or F3 arrays", () => {
    expect(FINANCE_F2_ERROR_CODES).not.toContain("pdf_pending");
    expect(FINANCE_F2_ERROR_CODES).not.toContain("pdf_request_required");
    expect(FINANCE_F3_ERROR_CODES).not.toContain("pdf_pending");
    expect(FINANCE_F3_ERROR_CODES).not.toContain("pdf_request_required");
  });

  it("keeps conflict and not_implemented exclusive to webErrorCodeSchema", () => {
    for (const code of ["conflict", "not_implemented"] as const) {
      expect(apiErrorCodeSchema.safeParse(code).success).toBe(false);
      expect(webErrorCodeSchema.safeParse(code).success).toBe(true);
    }
  });
});

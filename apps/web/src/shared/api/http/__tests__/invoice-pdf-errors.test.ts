import { describe, expect, it } from "vitest";
import { ar } from "@/shared/i18n/ar";
import { en } from "@/shared/i18n/en";
import { lookup } from "@/shared/i18n/dictionary";
import { ApiError, errorKeyOf } from "../../api-error";
import { errorFromResponse } from "../http-errors";

const EXPECTED = {
  pdf_pending: {
    message_ar: "ملف PDF قيد التجهيز؛ حاول بعد لحظات.",
    message_en: "The PDF is being prepared; try again shortly.",
  },
  pdf_request_required: {
    message_ar: "اطلب نسخة PDF جديدة للفاتورة.",
    message_en: "Request a new PDF for this invoice.",
  },
} as const;

const NEW_CODES = ["pdf_pending", "pdf_request_required"] as const;

const SUPPLIED_DETAILS = [
  undefined,
  null,
  { reason: "synthetic-canary", attempt: 2 },
  [{ path: ["invoiceId"], code: "invalid_string" }],
  { code: "pdf_unavailable" },
] as const;

describe("P13 unit — web decoder and finance dictionary for invoice PDF errors", () => {
  it.each(NEW_CODES)(
    "decodes %s with empty details regardless of supplied details and ignores response messages",
    (code) => {
      for (const details of SUPPLIED_DETAILS) {
        const body = {
          code,
          message_ar: "نص بديل غير موثوق",
          message_en: "Untrusted synthetic message",
          ...(details === undefined ? {} : { details }),
        };
        const error = errorFromResponse(409, body);
        expect(error).toBeInstanceOf(ApiError);
        expect(error.code).toBe(code);
        expect(errorKeyOf(error)).toBe(code);
        expect(error.details).toEqual({});
        expect(error.message).toBe(code);
      }
    },
  );

  it.each(NEW_CODES)("resolves exact ar and en dictionary translations for %s", (code) => {
    expect(lookup(ar, `errors.${code}`)).toBe(EXPECTED[code].message_ar);
    expect(lookup(en, `errors.${code}`)).toBe(EXPECTED[code].message_en);
  });
});

describe("P13 controls — web error decoder unchanged for other cases", () => {
  it("maps a malformed 409 body to conflict", () => {
    const error = errorFromResponse(409, { notAnEnvelope: true });
    expect(error.code).toBe("conflict");
    expect(error.details).toEqual({});
  });

  it("maps an unknown code to unknown and preserves raw code in details.code", () => {
    const error = errorFromResponse(409, {
      code: "synthetic_future_code",
      details: { count: 3 },
    });
    expect(error.code).toBe("unknown");
    expect(error.details).toEqual({ count: 3, code: "synthetic_future_code" });
  });

  it("flattens validation issue lists for validation errors", () => {
    const error = errorFromResponse(400, {
      code: "validation",
      details: [{ path: ["invoice", "id"], code: "invalid_string" }],
    });
    expect(error.code).toBe("validation");
    expect(error.details).toEqual({ "invoice.id": "invalid_string" });
  });

  it("keeps pdf_busy, pdf_render_failed and the off marker unchanged", () => {
    for (const code of ["pdf_busy", "pdf_render_failed"] as const) {
      const error = errorFromResponse(503, { code, details: { info: "kept" } });
      expect(error.code).toBe(code);
      expect(error.details).toEqual({ info: "kept" });
      expect(lookup(ar, `errors.${code}`)).not.toBeNull();
      expect(lookup(en, `errors.${code}`)).not.toBeNull();
    }
    const off = errorFromResponse(503, {
      code: "unknown",
      details: { code: "pdf_unavailable" },
    });
    expect(off.code).toBe("unknown");
    expect(off.details).toEqual({ code: "pdf_unavailable" });
  });
});

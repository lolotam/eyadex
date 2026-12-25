import { HttpException, type ArgumentsHost } from "@nestjs/common";
import type { ApiErrorCode } from "@eyadex/contracts/common";
import { describe, expect, it, vi } from "vitest";
import { ZodError, z } from "zod";

import { ApiError, ServiceUnavailableError, codeForStatus } from "../errors.ts";
import { EnvelopeExceptionFilter } from "../exception.filter.ts";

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
  "synthetic-detail",
  42,
] as const;

function createHost() {
  const header = vi.fn().mockReturnThis();
  const status = vi.fn().mockReturnThis();
  const send = vi.fn().mockReturnThis();
  const logError = vi.fn();
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({ header, status, send }),
      getRequest: () => ({ log: { error: logError } }),
    }),
  } as unknown as ArgumentsHost;
  return { host, header, status, send, logError };
}

describe("P13 unit — server invoice PDF typed errors", () => {
  it.each(NEW_CODES)(
    "%s has status 409, drops supplied details, and emits exactly three envelope fields",
    (code) => {
      for (const details of SUPPLIED_DETAILS) {
        const error =
          details === undefined ? new ApiError(code) : new ApiError(code as ApiErrorCode, details);
        expect(error.status).toBe(409);
        expect(error.code).toBe(code);
        expect(error.details).toBeUndefined();
        expect(error.cause).toBeUndefined();
        const envelope = error.toEnvelope();
        expect(Object.keys(envelope).sort()).toEqual(["code", "message_ar", "message_en"]);
        expect(Object.prototype.hasOwnProperty.call(envelope, "details")).toBe(false);
        expect(envelope).toEqual({
          code,
          message_ar: EXPECTED[code].message_ar,
          message_en: EXPECTED[code].message_en,
        });
      }
    },
  );

  it.each(NEW_CODES)(
    "EnvelopeExceptionFilter sends 409 for %s with no Retry-After and no details",
    (code) => {
      const filter = new EnvelopeExceptionFilter();
      for (const details of SUPPLIED_DETAILS) {
        const { host, header, status, send, logError } = createHost();
        const error =
          details === undefined ? new ApiError(code) : new ApiError(code as ApiErrorCode, details);
        filter.catch(error, host);
        expect(status).toHaveBeenCalledWith(409);
        expect(header).not.toHaveBeenCalled();
        expect(logError).not.toHaveBeenCalled();
        const sent = send.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(Object.keys(sent).sort()).toEqual(["code", "message_ar", "message_en"]);
        expect(sent).toEqual({ code, ...EXPECTED[code] });
      }
    },
  );
});

describe("P13 controls — generic 409 and existing PDF errors", () => {
  it("never maps a generic HTTP 409 to pdf_pending or pdf_request_required", () => {
    expect(codeForStatus(409)).toBe("two_factor_busy");
    const filter = new EnvelopeExceptionFilter();
    const { host, header, status, send } = createHost();
    filter.catch(new HttpException("conflict", 409), host);
    expect(status).toHaveBeenCalledWith(409);
    expect(header).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[0]).toMatchObject({ code: "two_factor_busy" });
  });

  it("keeps Retry-After: 2 on pdf_busy only", () => {
    const filter = new EnvelopeExceptionFilter();
    const busy = createHost();
    filter.catch(new ApiError("pdf_busy"), busy.host);
    expect(busy.status).toHaveBeenCalledWith(503);
    expect(busy.header).toHaveBeenCalledWith("retry-after", "2");

    const failed = createHost();
    filter.catch(new ApiError("pdf_render_failed"), failed.host);
    expect(failed.status).toHaveBeenCalledWith(503);
    expect(failed.header).not.toHaveBeenCalled();
  });

  it("keeps ServiceUnavailableError off marker as 503 unknown with details.code", () => {
    const filter = new EnvelopeExceptionFilter();
    const { host, header, status, send } = createHost();
    filter.catch(new ServiceUnavailableError({ code: "pdf_unavailable" }), host);
    expect(status).toHaveBeenCalledWith(503);
    expect(header).not.toHaveBeenCalled();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      code: "unknown",
      details: { code: "pdf_unavailable" },
    });
  });

  it("keeps validation details intact for ZodError", () => {
    const filter = new EnvelopeExceptionFilter();
    const parsed = z.object({ id: z.string().uuid() }).safeParse({ id: "bad" });
    expect(parsed.success).toBe(false);
    const { host, status, send } = createHost();
    filter.catch(new ZodError(parsed.error!.issues), host);
    expect(status).toHaveBeenCalledWith(400);
    const sent = send.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent["code"]).toBe("validation");
    expect(Array.isArray(sent["details"])).toBe(true);
  });
});

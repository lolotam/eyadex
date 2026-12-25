import type { FastifyReply } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

import { ApiError, ServiceUnavailableError } from "../../../shared/errors.ts";
import type { ClinicRequest } from "../../identity/index.ts";
import { InvoicePdfStatusController } from "../http/invoice-pdf-status.controller.ts";
import type { InvoicePdfRateLimit } from "../ports/invoice-pdf-rate-limit.ts";
import type { InvoicePdfStatusReader } from "../queries/invoice-pdf-status.ts";

const CLINIC = "0192aaaa-0000-7000-8000-000000000010";
const USER = "0192aaaa-0000-7000-8000-000000000020";
const MEMBER = "0192aaaa-0000-7000-8000-000000000030";
const INVOICE = "0192aaaa-0000-7000-8000-000000000060";

const makeRequest = (
  overrides: { url?: string; headers?: Record<string, string | undefined>; method?: string } = {},
) =>
  ({
    method: overrides.method ?? "GET",
    url: overrides.url ?? `/v1/invoices/${INVOICE}/pdf/status`,
    headers: overrides.headers ?? {},
    raw: { rawHeaders: [] },
    clinicContext: {
      clinicId: CLINIC,
      userId: USER,
      membershipId: MEMBER,
      permissions: ["view:invoices:clinic"],
      branchScope: { all: true },
    },
  }) as unknown as ClinicRequest;

const makeReply = () => {
  const headers: Record<string, string> = {};
  const reply = {
    header: vi.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
      return reply;
    }),
  };
  return { reply: reply as unknown as FastifyReply, headers };
};

const captureError = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (error) {
    return error;
  }
};

describe("InvoicePdfStatusController (P1)", () => {
  it("normalizes an upper-case :id to lower case before calling the reader", async () => {
    const status: InvoicePdfStatusReader = {
      status: vi.fn(async () => ({ status: "ready" as const })),
    };
    const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
    const controller = new InvoicePdfStatusController(status, limiter);
    const { reply } = makeReply();

    const result = await controller.read(makeRequest(), INVOICE.toUpperCase(), reply);
    expect(result).toStrictEqual({ status: "ready" });
    expect(status.status).toHaveBeenCalledWith(expect.anything(), INVOICE);
  });

  it.each([
    ["non-empty query string", { url: `/v1/invoices/${INVOICE}/pdf/status?secret=1` }],
    ["content-length above zero", { headers: { "content-length": "12" } }],
    ["transfer-encoding header", { headers: { "transfer-encoding": "chunked" } }],
  ])("rejects %s as validation with no details before limiter or reader", async (_label, req) => {
    const status: InvoicePdfStatusReader = {
      status: vi.fn(async () => ({ status: "ready" as const })),
    };
    const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
    const controller = new InvoicePdfStatusController(status, limiter);
    const { reply } = makeReply();

    const error = await captureError(controller.read(makeRequest(req), INVOICE, reply));
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("validation");
    expect((error as ApiError).status).toBe(400);
    expect((error as ApiError).details).toBeUndefined();
    expect(limiter.charge).not.toHaveBeenCalled();
    expect(status.status).not.toHaveBeenCalled();
  });

  it("throws rate_limited, sets retry-after, and never calls the reader when limited", async () => {
    const status: InvoicePdfStatusReader = {
      status: vi.fn(async () => ({ status: "ready" as const })),
    };
    const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => 37) };
    const controller = new InvoicePdfStatusController(status, limiter);
    const { reply, headers } = makeReply();

    const error = await captureError(controller.read(makeRequest(), INVOICE, reply));
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("rate_limited");
    expect((error as ApiError).status).toBe(429);
    expect(headers["retry-after"]).toBe("37");
    expect(status.status).not.toHaveBeenCalled();
  });

  it("propagates unmarked 503 unknown and never calls the reader when the limiter throws", async () => {
    const status: InvoicePdfStatusReader = {
      status: vi.fn(async () => ({ status: "ready" as const })),
    };
    const limiter: InvoicePdfRateLimit = {
      charge: vi.fn(async () => {
        throw new ServiceUnavailableError();
      }),
    };
    const controller = new InvoicePdfStatusController(status, limiter);
    const { reply } = makeReply();

    const error = await captureError(controller.read(makeRequest(), INVOICE, reply));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect((error as ApiError).status).toBe(503);
    expect((error as ApiError).code).toBe("unknown");
    expect((error as ApiError).details).toBeUndefined();
    expect(status.status).not.toHaveBeenCalled();
  });

  it.each([
    ["extra property", { status: "ready", jobId: "x" }],
    ["non-object", "ready"],
    ["unknown status word", { status: "queued" }],
    ["null", null],
  ])(
    "turns an invalid reader result (%s) into sanitized ApiError(unknown)",
    async (_label, bad) => {
      const status: InvoicePdfStatusReader = {
        status: vi.fn(async () => bad as unknown as { status: "ready" }),
      };
      const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
      const controller = new InvoicePdfStatusController(status, limiter);
      const { reply } = makeReply();

      const error = await captureError(controller.read(makeRequest(), INVOICE, reply));
      expect(error).not.toBeInstanceOf(ZodError);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe("unknown");
      expect((error as ApiError).status).toBe(500);
      expect((error as ApiError).details).toBeUndefined();
    },
  );

  it("charges the limiter before calling the status reader", async () => {
    const calls: string[] = [];
    const status: InvoicePdfStatusReader = {
      status: vi.fn(async () => {
        calls.push("reader");
        return { status: "pending" as const };
      }),
    };
    const limiter: InvoicePdfRateLimit = {
      charge: vi.fn(async () => {
        calls.push("limiter");
        return null;
      }),
    };
    const controller = new InvoicePdfStatusController(status, limiter);
    const { reply } = makeReply();

    await controller.read(makeRequest(), INVOICE, reply);
    expect(calls).toEqual(["limiter", "reader"]);
  });

  it("calls the reader once and charges nothing when no limiter is bound (route off)", async () => {
    const status: InvoicePdfStatusReader = {
      status: vi.fn(async () => {
        throw new ServiceUnavailableError({ code: "pdf_unavailable" });
      }),
    };
    const controller = new InvoicePdfStatusController(status);
    const { reply } = makeReply();

    const error = await captureError(controller.read(makeRequest(), INVOICE, reply));
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect((error as ApiError).details).toStrictEqual({ code: "pdf_unavailable" });
    expect(status.status).toHaveBeenCalledTimes(1);
  });
});

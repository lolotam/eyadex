import type { FastifyReply } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

import { ApiError } from "../../../shared/errors.ts";
import type { ClinicRequest } from "../../identity/index.ts";
import { InvoicePdfRequestController } from "../http/invoice-pdf-request.controller.ts";
import type { InvoicePdfRateLimit } from "../ports/invoice-pdf-rate-limit.ts";
import type { InvoicePdfRequest } from "../ports/invoice-pdf-request.ts";

const CLINIC = "0192bbbb-0000-7000-8000-000000000010";
const USER = "0192bbbb-0000-7000-8000-000000000020";
const MEMBER = "0192bbbb-0000-7000-8000-000000000030";
const INVOICE = "0192bbbb-0000-7000-8000-000000000060";
const KEY = "req-unit-key-1";

const makeRequest = (
  overrides: {
    url?: string;
    headers?: Record<string, string | undefined>;
    rawHeaders?: string[];
  } = {},
) =>
  ({
    method: "POST",
    url: overrides.url ?? `/v1/invoices/${INVOICE}/pdf`,
    headers: overrides.headers ?? { "idempotency-key": KEY },
    raw: { rawHeaders: overrides.rawHeaders ?? ["Idempotency-Key", KEY] },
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
  let statusCode = 200;
  const reply = {
    code: vi.fn((code: number) => {
      statusCode = code;
      return reply;
    }),
    header: vi.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
      return reply;
    }),
  };
  return {
    reply: reply as unknown as FastifyReply,
    headers,
    getStatus: () => statusCode,
  };
};

const captureError = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (error) {
    return error;
  }
};

describe("InvoicePdfRequestController", () => {
  it("refuses duplicate rawHeaders in different cases even when joined without a space, without charging the limiter", async () => {
    const submissions: InvoicePdfRequest = {
      submit: vi.fn(async () => ({ status: "pending" as const })),
    };
    const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
    const controller = new InvoicePdfRequestController(submissions, limiter);
    const { reply } = makeReply();

    const error = await captureError(
      controller.request(
        makeRequest({
          headers: { "idempotency-key": "a,b" },
          rawHeaders: ["Idempotency-Key", "a", "idempotency-key", "b"],
        }),
        INVOICE,
        {},
        reply,
      ),
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("validation");
    expect((error as ApiError).status).toBe(400);
    expect((error as ApiError).details).toBeUndefined();
    expect(limiter.charge).not.toHaveBeenCalled();
    expect(submissions.submit).not.toHaveBeenCalled();
  });

  it.each([
    ["non-empty query string", { url: `/v1/invoices/${INVOICE}/pdf?x=1` }, {}, false],
    ["missing key", { headers: {}, rawHeaders: [] }, {}, true],
    ["malformed key", { headers: { "idempotency-key": "has space" }, rawHeaders: [] }, {}, true],
    ["non-empty body", {}, { extra: true }, false],
  ])(
    "runs structural validation (%s) before charging the limiter",
    async (_label, reqOverrides, body, usesKeyOf) => {
      const submissions: InvoicePdfRequest = {
        submit: vi.fn(async () => ({ status: "pending" as const })),
      };
      const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
      const controller = new InvoicePdfRequestController(submissions, limiter);
      const { reply } = makeReply();

      const error = await captureError(
        controller.request(makeRequest(reqOverrides), INVOICE, body, reply),
      );
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe("validation");
      expect((error as ApiError).status).toBe(400);
      // keyOf() adds [{ path: ["Idempotency-Key"], code: "required" }]; query/body/dup-header have no details.
      if (!usesKeyOf) expect((error as ApiError).details).toBeUndefined();
      expect(limiter.charge).not.toHaveBeenCalled();
      expect(submissions.submit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["extra property", { status: "ready", jobId: "secret-job" }],
    ["non-object", "ready"],
    ["unknown status word", { status: "queued" }],
    ["null", null],
  ])("turns an invalid submission result (%s) into sanitized 500 unknown", async (_label, bad) => {
    const submissions: InvoicePdfRequest = {
      submit: vi.fn(async () => bad as unknown as { status: "ready" }),
    };
    const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
    const controller = new InvoicePdfRequestController(submissions, limiter);
    const { reply } = makeReply();

    const error = await captureError(controller.request(makeRequest(), INVOICE, {}, reply));
    expect(error).not.toBeInstanceOf(ZodError);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("unknown");
    expect((error as ApiError).status).toBe(500);
    expect((error as ApiError).details).toBeUndefined();
  });

  it("ignores If-Match and answers 202 for pending and 200 for ready", async () => {
    const submissions: InvoicePdfRequest = {
      submit: vi
        .fn()
        .mockResolvedValueOnce({ status: "pending" as const })
        .mockResolvedValueOnce({ status: "ready" as const }),
    };
    const limiter: InvoicePdfRateLimit = { charge: vi.fn(async () => null) };
    const controller = new InvoicePdfRequestController(submissions, limiter);
    const req = makeRequest({
      headers: { "idempotency-key": KEY, "if-match": '"not-a-version"' },
    });

    const first = makeReply();
    expect(await controller.request(req, INVOICE.toUpperCase(), {}, first.reply)).toStrictEqual({
      status: "pending",
    });
    expect(first.getStatus()).toBe(202);

    const second = makeReply();
    expect(await controller.request(req, INVOICE, {}, second.reply)).toStrictEqual({
      status: "ready",
    });
    expect(second.getStatus()).toBe(200);
    expect(submissions.submit).toHaveBeenNthCalledWith(1, expect.anything(), INVOICE, KEY);
  });
});

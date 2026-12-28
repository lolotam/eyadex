import { afterEach, describe, expect, it, vi } from "vitest";
import type { Persona } from "@eyadex/contracts/session";
import { ApiError } from "../../api-error";
import { createHttpApiClient } from "../http-adapter";
import { createTransport } from "../http-transport";
import { CLINIC, clientWith, code } from "./fetch-stub";

afterEach(() => vi.restoreAllMocks());

const persona: Persona = { kind: "clinic_admin", clinicId: CLINIC, memberId: null };
const INVOICE = "0190b000-0000-7000-8000-000000000009";
const PDF_ROUTE = `/api/v1/invoices/${INVOICE}/pdf`;

describe("the invoice PDF request and status routes (ADR-0044 §1)", () => {
  it("the request sends an empty body and the key as a header, and reads the strict status", async () => {
    const { calls, api } = clientWith(() => ({ status: 202, body: { status: "pending" } }));
    const answer = await api.finance.requestInvoicePdf(persona, INVOICE, "key-1");
    expect(answer).toEqual({ status: "pending" });
    expect(calls[0]).toMatchObject({ url: PDF_ROUTE, method: "POST", body: {} });
    expect(calls[0]?.headers["Idempotency-Key"]).toBe("key-1");
    expect(JSON.stringify(calls[0]?.url)).not.toContain("key-1");
  });

  it("the status reads by URL alone, with no query and no body", async () => {
    const { calls, api } = clientWith(() => ({ body: { status: "ready" } }));
    expect(await api.finance.invoicePdfStatus(persona, INVOICE)).toEqual({ status: "ready" });
    expect(calls[0]).toMatchObject({ url: `${PDF_ROUTE}/status`, method: "GET", body: undefined });
  });

  it.each([
    { status: "pending", job: "synthetic-job" },
    { status: "ready", attempt: 2 },
    { status: "exploded" },
    {},
  ] as const)("a body with metadata or a foreign status word is drift: %s", async (body) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { api } = clientWith(() => ({ body: body as unknown }));
    expect((await code(api.finance.invoicePdfStatus(persona, INVOICE))).code).toBe("unknown");
    expect((await code(api.finance.requestInvoicePdf(persona, INVOICE, "k"))).code).toBe("unknown");
  });

  it("the typed refusals and the limiter's wait arrive as codes with typed metadata only", async () => {
    const { api } = clientWith((call) => {
      // The request and the download share the URL; the method tells them apart.
      if (call.url === PDF_ROUTE && call.method === "POST") {
        return {
          status: 429,
          body: { code: "rate_limited", details: { note: "kept" } },
          headers: { "Retry-After": "7" },
        };
      }
      if (call.url === `${PDF_ROUTE}/status`) {
        return { status: 503, body: { code: "pdf_busy" }, headers: { "Retry-After": "2" } };
      }
      return {
        status: 409,
        body: { code: "pdf_pending", details: { marker: "no" } },
        headers: { "Retry-After": "5" },
      };
    });
    const errorOf = (call: Promise<unknown>) =>
      call.then(
        () => null,
        (e: unknown) => e,
      ) as Promise<ApiError | null>;
    const limited = await errorOf(api.finance.requestInvoicePdf(persona, INVOICE, "k"));
    expect(limited?.code).toBe("rate_limited");
    expect(limited?.retryAfterSeconds).toBe(7);
    expect(limited?.details).toEqual({ note: "kept" });
    const busy = await errorOf(api.finance.invoicePdfStatus(persona, INVOICE));
    expect(busy?.code).toBe("pdf_busy");
    expect(busy?.retryAfterSeconds).toBe(2);
    // The pending refusal carries no detail and no wait, whatever the response says.
    const pending = await errorOf(api.finance.pdf(persona, INVOICE));
    expect(pending?.code).toBe("pdf_pending");
    expect(pending?.details).toEqual({});
    expect(pending?.retryAfterSeconds).toBeUndefined();
  });
});

/** A raw-response stub for the binary route: no JSON, the headers are the contract. */
function rawFetch(answer: (url: string) => Response) {
  return vi.fn(async (input: RequestInfo | URL) =>
    answer(String(input)),
  ) as unknown as typeof fetch;
}

function pdfResponse(
  chunks: Uint8Array[],
  type = "application/pdf",
  extra: Record<string, string> = {},
) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Content-Length": String(chunks.reduce((n, c) => n + c.byteLength, 0)),
      ...extra,
    },
  });
}

/** A one-chunk-then-hanging stream: the test decides when (and whether) the read ever ends. */
function hangingPdf(
  rejects: Array<(error: unknown) => void>,
  signal: AbortSignal,
  reason: unknown,
) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x25, 0x44]));
      },
      pull() {
        return new Promise<never>((_resolve, reject) => {
          rejects.push(reject);
          signal.addEventListener("abort", () => reject(reason), { once: true });
        });
      },
    }),
    { status: 200, headers: { "Content-Type": "application/pdf" } },
  );
}

describe("the invoice PDF download (ADR-0044 §4, C2 bounds)", () => {
  const open = (fetchImpl: typeof fetch) =>
    createHttpApiClient(fetchImpl, () => new Date("2026-01-31T10:00:00Z")).finance;

  it("delivers the whole document as an application/pdf blob", async () => {
    const bytes = new Uint8Array(2048).fill(0x25);
    const api = open(rawFetch(() => pdfResponse([bytes])));
    const file = await api.pdf(persona, INVOICE);
    expect(file.type).toBe("application/pdf");
    expect(file.size).toBe(2048);
  });

  it("keeps one byte and refuses none; the exact bound passes and none above it", async () => {
    const one = pdfResponse([new Uint8Array([0x25])]);
    const exact = pdfResponse([new Uint8Array(5_242_880).fill(0x25)]);
    const over = pdfResponse([new Uint8Array(5_242_881).fill(0x25)]);
    let n = 0;
    const api = open(rawFetch(() => [one, exact, over][n++]!));
    expect((await api.pdf(persona, INVOICE)).size).toBe(1);
    expect((await api.pdf(persona, INVOICE)).size).toBe(5_242_880);
    expect((await code(api.pdf(persona, INVOICE))).code).toBe("unknown");
  });

  it("refuses another content type and a declared length above the bound, closing the body", async () => {
    let cancelled = 0;
    const html = new Response("<html>synthetic</html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
    const big = new Response(
      new ReadableStream({
        start() {},
        cancel() {
          cancelled += 1;
        },
      }),
      { status: 200, headers: { "Content-Type": "application/pdf", "Content-Length": "6000000" } },
    );
    let n = 0;
    const api = open(rawFetch(() => [html, big][n++]!));
    expect((await code(api.pdf(persona, INVOICE))).code).toBe("unknown");
    expect((await code(api.pdf(persona, INVOICE))).code).toBe("unknown");
    // The oversized body was judged from its headers: the stream was cancelled, never read.
    expect(cancelled).toBe(1);
  });

  it("cuts a body that runs past the bound and refuses an empty or broken one", async () => {
    const meg = () => new Uint8Array(1_048_576).fill(0x25);
    const overrun = pdfResponse([meg(), meg(), meg(), meg(), meg(), meg()]);
    const empty = pdfResponse([]);
    const broken = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x25]));
          controller.error(new Error("synthetic transport failure"));
        },
      }),
      { status: 200, headers: { "Content-Type": "application/pdf" } },
    );
    let n = 0;
    const api = open(rawFetch(() => [overrun, empty, broken][n++]!));
    for (let i = 0; i < 3; i += 1) {
      expect((await code(api.pdf(persona, INVOICE))).code).toBe("unknown");
    }
  });

  it("an aborted call ends with the signal's reason, mid-stream included, never an ApiError", async () => {
    const reason = new Error("synthetic abort reason");
    const controller = new AbortController();
    const rejects: Array<(error: unknown) => void> = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal?.aborted) throw reason;
      return hangingPdf(rejects, init?.signal ?? new AbortController().signal, reason);
    }) as unknown as typeof fetch;
    const api = open(fetchImpl);
    // Aborted before the call: the transport answers with the reason alone.
    controller.abort(reason);
    await expect(api.pdf(persona, INVOICE, controller.signal)).rejects.toBe(reason);
    // Aborted while the body is being read: the same, no bytes kept.
    const live = new AbortController();
    const call = api.pdf(persona, INVOICE, live.signal);
    await Promise.resolve();
    await Promise.resolve();
    live.abort(reason);
    await expect(call).rejects.toBe(reason);
  });
});

import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import { writeFinanceAudit } from "../../../shared/finance-audit.ts";
import { createDeferred } from "./invoice-pdf-object-fixtures.ts";
import {
  assertBothSlotsFree,
  R6_INVOICE,
  r6Actor,
  setupR6,
} from "./invoice-pdf-download-r6-fixtures.ts";

const captured = vi.hoisted(() => ({ buffers: [] as Buffer[] }));

vi.mock("../../../shared/finance-audit.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/finance-audit.ts")>();
  return {
    ...actual,
    writeFinanceAudit: vi.fn(async () => undefined),
    financeAuditExists: vi.fn(async () => false),
  };
});

vi.mock("../use-cases/download-invoice-pdf/read-invoice-pdf.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../use-cases/download-invoice-pdf/read-invoice-pdf.ts")>();
  return {
    ...actual,
    readInvoicePdf: async (
      deps: Parameters<typeof actual.readInvoicePdf>[0],
      target: Parameters<typeof actual.readInvoicePdf>[1],
      signal: Parameters<typeof actual.readInvoicePdf>[2],
      hooks?: Parameters<typeof actual.readInvoicePdf>[3],
    ) => {
      const buf = await actual.readInvoicePdf(deps, target, signal, hooks);
      captured.buffers.push(buf);
      return buf;
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  captured.buffers.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DownloadInvoicePdf Round 6 reread, stillLive, step-2, and busy guards (5, 6a, 9, C)", () => {
  it("5: skips the failure reread when caller aborted during objects.get", async () => {
    const controller = new AbortController();
    const s = await setupR6({
      objectsGet: async () => {
        controller.abort();
        throw new Error("store_aborted");
      },
    });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, controller.signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("pdf_render_failed");
    expect(s.db.withTenant).toHaveBeenCalledTimes(1);
    assertBothSlotsFree(s.reads);
  });

  it("6a: refuses stillLive false with 409 pdf_request_required, zero audit, and zeroed buffer", async () => {
    const s = await setupR6({ stillLive: async () => false });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ code: "pdf_request_required", status: 409 });
    expect(writeFinanceAudit).not.toHaveBeenCalled();
    expect(captured.buffers[0]!.every((b) => b === 0)).toBe(true);
    assertBothSlotsFree(s.reads);
  });

  it("9: refuses head.number mismatch at step 2 with 503 and takes zero ledger locks", async () => {
    const s = await setupR6({ secondHeadNumber: "SLMD-2026-999999" });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ code: "pdf_render_failed", status: 503 });
    expect(s.state.lockBundle).not.toHaveBeenCalled();
    expect(s.state.readBundle).toHaveBeenCalledTimes(1);
    expect(writeFinanceAudit).not.toHaveBeenCalled();
    assertBothSlotsFree(s.reads);
  });

  it("C: deterministic third-read 503 pdf_busy with fake timers and slot reuse", async () => {
    vi.useFakeTimers();
    const gates = [createDeferred<void>(), createDeferred<void>()];
    const entered = [createDeferred<void>(), createDeferred<void>()];
    let n = 0;
    const s = await setupR6({
      objectsGet: async () => {
        const idx = n++;
        entered[idx]?.resolve();
        await gates[idx]?.promise;
        return {
          source: Readable.from([s.sealed.ciphertext]),
          storedLength: s.sealed.storedLength,
        };
      },
    });
    const r1 = s.download.open(r6Actor, R6_INVOICE, new AbortController().signal);
    const r2 = s.download.open(r6Actor, R6_INVOICE, new AbortController().signal);
    await Promise.all([entered[0]!.promise, entered[1]!.promise]);

    const r3 = await s.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(r3).toBeInstanceOf(ApiError);
    expect(r3).toMatchObject({ code: "pdf_busy", status: 503 });

    gates[0]!.resolve();
    gates[1]!.resolve();
    const [o1, o2] = await Promise.all([r1, r2]);
    o1.release();
    o2.release();
    assertBothSlotsFree(s.reads);
  });

  it("R7: consults latch before acquire() when latched AND both slots are taken", async () => {
    vi.useFakeTimers();
    const gates = [createDeferred<void>(), createDeferred<void>()];
    const entered = [createDeferred<void>(), createDeferred<void>()];
    let n = 0;
    const s = await setupR6({
      objectsGet: async () => {
        const idx = n++;
        entered[idx]?.resolve();
        await gates[idx]?.promise;
        return {
          source: Readable.from([s.sealed.ciphertext]),
          storedLength: s.sealed.storedLength,
        };
      },
    });
    const r1 = s.download.open(r6Actor, R6_INVOICE, new AbortController().signal);
    const r2 = s.download.open(r6Actor, R6_INVOICE, new AbortController().signal);
    await Promise.all([entered[0]!.promise, entered[1]!.promise]);

    s.reads.latchCleanupFailure();
    const acquireSpy = vi.spyOn(s.reads, "acquire");
    const r3 = await s.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(r3).toBeInstanceOf(ApiError);
    expect(r3).toMatchObject({ code: "pdf_render_failed", status: 503 });
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(s.objects.get).toHaveBeenCalledTimes(2);

    gates[0]!.resolve();
    gates[1]!.resolve();
    const [o1, o2] = await Promise.all([r1, r2]);
    o1.release();
    o2.release();
    assertBothSlotsFree(s.reads);
  });
});

import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import { financeAuditExists, writeFinanceAudit } from "../../../shared/finance-audit.ts";
import { DOWNLOAD_OBJECT_BUDGET_MS } from "../domain/invoice-pdf-download.ts";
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

describe("DownloadInvoicePdf Round 6 commit and timer guards (2, 3, 4)", () => {
  it("2a: aborts before writeFinanceAudit -> 503, zero audit rows, and zeroes buffer (4)", async () => {
    const controller = new AbortController();
    const s = await setupR6({
      stillLive: async () => {
        controller.abort();
        return true;
      },
    });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, controller.signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("pdf_render_failed");
    expect(writeFinanceAudit).not.toHaveBeenCalled();
    expect(captured.buffers).toHaveLength(1);
    expect(captured.buffers[0]!.every((b) => b === 0)).toBe(true);
    assertBothSlotsFree(s.reads);
  });

  it("2b: aborts after commit -> 503, bytes withheld and zeroed (4), one audit row exists", async () => {
    const controller = new AbortController();
    const s = await setupR6({ afterPass2Commit: () => controller.abort() });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, controller.signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("pdf_render_failed");
    expect(writeFinanceAudit).toHaveBeenCalledTimes(1);
    expect(captured.buffers[0]!.every((b) => b === 0)).toBe(true);
    assertBothSlotsFree(s.reads);
  });

  it("3: leaves zero pending timers after success, object error, and deadline abort", async () => {
    vi.useFakeTimers();
    const ok = await setupR6();
    const opened = await ok.download.open(r6Actor, R6_INVOICE, new AbortController().signal);
    opened.release();
    expect(vi.getTimerCount()).toBe(0);

    const err = await setupR6({
      objectsGet: async () => {
        throw new Error("boom");
      },
    });
    await err.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch(() => undefined);
    expect(vi.getTimerCount()).toBe(0);

    const never = await setupR6({
      objectsGet: async () => ({
        source: new Readable({ read() {} }),
        storedLength: 256,
      }),
    });
    const p = never.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(DOWNLOAD_OBJECT_BUDGET_MS);
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("2c: id generator throwing in commit() -> ApiError unknown, zeroed buffer, no audit or reconcile, slot free, no timer", async () => {
    vi.useFakeTimers();
    const s = await setupR6({
      ids: {
        newId: () => {
          throw new Error("synthetic_id_failure");
        },
      },
    });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("unknown");
    expect(captured.buffers).toHaveLength(1);
    expect(captured.buffers[0]!.every((b) => b === 0)).toBe(true);
    expect(writeFinanceAudit).not.toHaveBeenCalled();
    expect(financeAuditExists).not.toHaveBeenCalled();
    assertBothSlotsFree(s.reads);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("2d: lost commit ack zeroes buffer before reconcile asks financeAuditExists (kills C4)", async () => {
    vi.useFakeTimers();
    let bufferZeroAtReconcile = false;
    vi.mocked(financeAuditExists).mockImplementationOnce(async () => {
      expect(captured.buffers).toHaveLength(1);
      bufferZeroAtReconcile = captured.buffers[0]!.every((b) => b === 0);
      expect(bufferZeroAtReconcile).toBe(true);
      return true;
    });
    const s = await setupR6({
      afterPass2Commit: () => {
        throw new Error("connection_lost_on_commit");
      },
    });
    const caught = await s.download
      .open(r6Actor, R6_INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("unknown");
    expect(writeFinanceAudit).toHaveBeenCalledTimes(1);
    expect(financeAuditExists).toHaveBeenCalledTimes(1);
    expect(bufferZeroAtReconcile).toBe(true);
    assertBothSlotsFree(s.reads);
    expect(vi.getTimerCount()).toBe(0);
  });
});

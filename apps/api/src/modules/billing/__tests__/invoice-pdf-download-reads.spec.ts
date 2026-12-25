import { describe, expect, it, vi } from "vitest";

import { InvoicePdfReads } from "../use-cases/download-invoice-pdf/invoice-pdf-reads.ts";

describe("InvoicePdfReads handle, latch, and drain (P20 / B17 / §12.1)", () => {
  it("allows two concurrent reads, returns null for a third, and frees a slot on release", () => {
    const reads = new InvoicePdfReads();
    const first = reads.acquire();
    const second = reads.acquire();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.signal.aborted).toBe(false);
    expect(second!.signal.aborted).toBe(false);

    expect(reads.acquire()).toBeNull();

    first!.release();
    const third = reads.acquire();
    expect(third).not.toBeNull();
    expect(reads.acquire()).toBeNull();

    second!.release();
    third!.release();
  });

  it("makes release idempotent so releasing one handle twice never frees another slot", () => {
    const reads = new InvoicePdfReads();
    const first = reads.acquire()!;
    const second = reads.acquire()!;

    first.release();
    first.release();
    const third = reads.acquire();
    expect(third).not.toBeNull();
    expect(reads.acquire()).toBeNull();

    second.release();
    third!.release();
  });

  it("sets latched idempotently, fires onCleanupFailure once even if it throws, and still returns handles from acquire", () => {
    const onCleanupFailure = vi.fn(() => {
      throw new Error("callback_boom");
    });
    const reads = new InvoicePdfReads({ onCleanupFailure });
    expect(reads.latched).toBe(false);

    expect(() => reads.latchCleanupFailure()).toThrow("callback_boom");
    expect(reads.latched).toBe(true);
    expect(() => reads.latchCleanupFailure()).not.toThrow();
    expect(onCleanupFailure).toHaveBeenCalledTimes(1);

    // Per §12.1: the use case consults `latched`; acquire() still returns a handle when not draining.
    const handle = reads.acquire();
    expect(handle).not.toBeNull();
    handle!.release();
  });

  it("stops new reads on drain, aborts every outstanding handle, and resolves only after each releases", async () => {
    const reads = new InvoicePdfReads();
    const first = reads.acquire()!;
    const second = reads.acquire()!;

    let drained = false;
    const draining = reads.drain().then(() => {
      drained = true;
    });

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(reads.acquire()).toBeNull();

    await Promise.resolve();
    expect(drained).toBe(false);

    first.release();
    await Promise.resolve();
    expect(drained).toBe(false);

    second.release();
    await draining;
    expect(drained).toBe(true);
  });

  it("refuses a slot taken from inside an abort listener while draining, and still settles", async () => {
    const reads = new InvoicePdfReads();
    const first = reads.acquire()!;
    let taken: ReturnType<InvoicePdfReads["acquire"]> | undefined;
    first.signal.addEventListener("abort", () => {
      taken = reads.acquire();
    });

    const draining = reads.drain();
    expect(first.signal.aborted).toBe(true);
    expect(taken).toBeNull();

    first.release();
    await draining;
  });

  it("handles drain() with no handle and calling drain() twice cleanly (P3-1)", async () => {
    const reads = new InvoicePdfReads();
    await reads.drain();
    await reads.drain();
    expect(reads.acquire()).toBeNull();
  });
});

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { PdfJobHeartbeat } from "./pdf-job-heartbeat.ts";
import type { PdfFenceAnswer, PdfJobFence } from "./ports/pdf-job-store.ts";

const fence: PdfJobFence = {
  clinicId: randomUUID(),
  jobId: randomUUID(),
  attempt: 1,
  fence: 1n,
  leaseToken: randomUUID(),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PdfJobHeartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid intervalMs %s with TypeError",
    (intervalMs) => {
      const store = {
        heartbeat: vi.fn(async (): Promise<PdfFenceAnswer> => ({ kind: "applied" })),
      };
      expect(() => new PdfJobHeartbeat(store, fence, new AbortController(), intervalMs)).toThrow(
        TypeError,
      );
    },
  );

  it("reschedules after an applied beat and keeps at most one beat in flight", async () => {
    const first = deferred<PdfFenceAnswer>();
    const second = deferred<PdfFenceAnswer>();
    const store = {
      heartbeat: vi
        .fn<() => Promise<PdfFenceAnswer>>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
    };
    const controller = new AbortController();
    const hb = new PdfJobHeartbeat(store, fence, controller, 1_000);
    try {
      expect(hb.outcome).toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.heartbeat).toHaveBeenCalledTimes(1);
      expect(store.heartbeat).toHaveBeenCalledWith(fence);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.heartbeat).toHaveBeenCalledTimes(1);

      first.resolve({ kind: "applied" });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.heartbeat).toHaveBeenCalledTimes(2);
      expect(hb.outcome).toBeNull();
      expect(controller.signal.aborted).toBe(false);

      second.resolve({ kind: "applied" });
      await hb.stop();
    } finally {
      first.resolve({ kind: "applied" });
      second.resolve({ kind: "applied" });
      await hb.stop();
    }
  });

  it("shares the pending beat when check() is called while one is in flight", async () => {
    const pending = deferred<PdfFenceAnswer>();
    const store = { heartbeat: vi.fn(() => pending.promise) };
    const controller = new AbortController();
    const hb = new PdfJobHeartbeat(store, fence, controller, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.heartbeat).toHaveBeenCalledTimes(1);

    const checkPromise = hb.check();
    expect(store.heartbeat).toHaveBeenCalledTimes(1);
    pending.resolve({ kind: "applied" });
    await checkPromise;
    expect(hb.outcome).toBeNull();
    await hb.stop();
  });

  it("runs a beat immediately when check() is called with none pending", async () => {
    const store = { heartbeat: vi.fn(async (): Promise<PdfFenceAnswer> => ({ kind: "applied" })) };
    const controller = new AbortController();
    const hb = new PdfJobHeartbeat(store, fence, controller, 10_000);
    await hb.check();
    expect(store.heartbeat).toHaveBeenCalledTimes(1);
    await hb.stop();
  });

  it("sets outcome to lost_lease, stops scheduling and aborts with pdf_lease_lost", async () => {
    const store = {
      heartbeat: vi.fn(async (): Promise<PdfFenceAnswer> => ({ kind: "lost_lease" })),
    };
    const controller = new AbortController();
    const hb = new PdfJobHeartbeat(store, fence, controller, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hb.outcome).toBe("lost_lease");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBeInstanceOf(PdfCauseError);
    expect((controller.signal.reason as PdfCauseError).pdfCause).toBe("pdf_lease_lost");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.heartbeat).toHaveBeenCalledTimes(1);
    await hb.stop();
  });

  it("sets outcome to db_error, stops scheduling and aborts with pdf_db_unavailable wrapping cause", async () => {
    const original = new Error("connection dropped");
    const store = { heartbeat: vi.fn(async () => Promise.reject(original)) };
    const controller = new AbortController();
    const hb = new PdfJobHeartbeat(store, fence, controller, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hb.outcome).toBe("db_error");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBeInstanceOf(PdfCauseError);
    expect((controller.signal.reason as PdfCauseError).pdfCause).toBe("pdf_db_unavailable");
    expect((controller.signal.reason as PdfCauseError).cause).toBe(original);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.heartbeat).toHaveBeenCalledTimes(1);
    await hb.stop();
  });

  it("drains the pending beat in stop() and schedules nothing afterwards", async () => {
    const pending = deferred<PdfFenceAnswer>();
    let drained = false;
    const store = { heartbeat: vi.fn(() => pending.promise) };
    const hb = new PdfJobHeartbeat(store, fence, new AbortController(), 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    const stopping = hb.stop().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    pending.resolve({ kind: "applied" });
    await stopping;
    expect(drained).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.heartbeat).toHaveBeenCalledTimes(1);
  });

  it("clears the armed timer after check() so stop() leaks no second beat (A1)", async () => {
    const store = { heartbeat: vi.fn(async (): Promise<PdfFenceAnswer> => ({ kind: "applied" })) };
    const hb = new PdfJobHeartbeat(store, fence, new AbortController(), 1_000);
    await hb.check();
    await hb.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.heartbeat).toHaveBeenCalledTimes(1);
  });

  it("keeps a single timer chain across multiple check() calls (A2)", async () => {
    const store = { heartbeat: vi.fn(async (): Promise<PdfFenceAnswer> => ({ kind: "applied" })) };
    const hb = new PdfJobHeartbeat(store, fence, new AbortController(), 1_000);
    try {
      await vi.advanceTimersByTimeAsync(500);
      await hb.check();
      expect(store.heartbeat).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(store.heartbeat).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(store.heartbeat).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(500);
      await hb.check();
      expect(store.heartbeat).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(store.heartbeat).toHaveBeenCalledTimes(6);
    } finally {
      await hb.stop();
    }
  });

  it("refuses check() after stop() without calling the store (A3)", async () => {
    const store = { heartbeat: vi.fn(async (): Promise<PdfFenceAnswer> => ({ kind: "applied" })) };
    const hb = new PdfJobHeartbeat(store, fence, new AbortController(), 1_000);
    await hb.stop();
    const failure = await hb.check().catch((error: unknown) => error);
    expect(store.heartbeat).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(PdfCauseError);
    expect((failure as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
  });
});

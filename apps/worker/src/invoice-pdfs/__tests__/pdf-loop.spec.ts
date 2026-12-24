import { describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PDF_TIMERS, PdfLoop, type PdfTickResult } from "../pdf-loop.ts";
import {
  createClock,
  createDeferred,
  createFakeTimers,
  flushMicrotasks,
} from "./pdf-schedule-fixtures.ts";

describe("PdfLoop", () => {
  it("is lazy on construction, schedules at 0 ms on first start(), and ignores duplicate or post-stop start()", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const tick = vi.fn(async (): Promise<PdfTickResult> => ({ kind: "stop" }));
    const onError = vi.fn();

    const loop = new PdfLoop({ tick, onError, timers: harness.timers });
    expect(harness.delays).toEqual([]);
    expect(tick).not.toHaveBeenCalled();

    loop.start();
    loop.start();
    expect(harness.delays).toEqual([0]);

    harness.fireNext();
    await flushMicrotasks();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(harness.pending()).toHaveLength(0);

    loop.start();
    expect(harness.delays).toEqual([0]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("enforces strict single-flight non-overlap between ticks", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const first = createDeferred<PdfTickResult>();
    const tick = vi
      .fn<(signal: AbortSignal) => Promise<PdfTickResult>>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce({ kind: "stop" });

    const loop = new PdfLoop({ tick, onError: vi.fn(), timers: harness.timers });
    loop.start();
    harness.fireNext();
    await flushMicrotasks();

    expect(tick).toHaveBeenCalledTimes(1);
    expect(harness.pending()).toHaveLength(0);

    first.resolve({ kind: "continue" });
    await flushMicrotasks();
    expect(harness.pending()).toHaveLength(1);
    expect(harness.pending()[0]?.delayMs).toBe(10);

    harness.fireNext();
    await flushMicrotasks();
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("yields 10 ms on continue and resets backoff failures", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const results: PdfTickResult[] = [
      { kind: "backoff" },
      { kind: "backoff" },
      { kind: "continue" },
      { kind: "backoff" },
      { kind: "stop" },
    ];
    const tick = vi.fn(async () => results.shift()!);
    const loop = new PdfLoop({ tick, onError: vi.fn(), timers: harness.timers });

    loop.start();
    for (let i = 0; i < 5; i += 1) {
      harness.fireNext();
      await flushMicrotasks();
    }
    expect(harness.delays).toEqual([0, 1_000, 2_000, 10, 1_000]);
  });

  it("validates sleep delayMs as safe int in 1..2_147_483_647 and resets failures on valid sleep", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const onError = vi.fn();
    const results: PdfTickResult[] = [
      { kind: "backoff" },
      { kind: "sleep", delayMs: 250 },
      { kind: "backoff" },
      { kind: "sleep", delayMs: 0 },
      { kind: "sleep", delayMs: -1 },
      { kind: "sleep", delayMs: 1.5 },
      { kind: "sleep", delayMs: Number.NaN },
      { kind: "sleep", delayMs: 2_147_483_648 },
      { kind: "stop" },
    ];
    const tick = vi.fn(async () => results.shift()!);
    const loop = new PdfLoop({ tick, onError, timers: harness.timers });

    loop.start();
    for (let i = 0; i < 9; i += 1) {
      harness.fireNext();
      await flushMicrotasks();
    }
    expect(onError).toHaveBeenCalledTimes(5);
    expect(harness.delays).toEqual([0, 1_000, 250, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
  });

  it("progresses backoff as 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    let count = 0;
    const tick = vi.fn(async (): Promise<PdfTickResult> => {
      count += 1;
      return count <= 7 ? { kind: "backoff" } : { kind: "stop" };
    });
    const loop = new PdfLoop({ tick, onError: vi.fn(), timers: harness.timers });

    loop.start();
    for (let i = 0; i < 8; i += 1) {
      harness.fireNext();
      await flushMicrotasks();
    }
    expect(harness.delays).toEqual([0, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  it("calls onError once on tick throw, swallows onError throw, and schedules backoff when running", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const boom = new Error("tick_boom");
    const onError = vi.fn(() => {
      throw new Error("logger_boom");
    });
    const tick = vi
      .fn<() => Promise<PdfTickResult>>()
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce({ kind: "stop" });

    const loop = new PdfLoop({ tick, onError, timers: harness.timers });
    loop.start();
    harness.fireNext();
    await flushMicrotasks();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(harness.delays).toEqual([0, 1_000]);

    harness.fireNext();
    await flushMicrotasks();
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("stop() latches synchronously, cancels pending timer, aborts with pdf_lease_aborted, suppresses onError, and memoizes drain", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const onError = vi.fn();
    let observedSignal: AbortSignal | undefined;
    const pendingTick = createDeferred<PdfTickResult>();

    const tick = vi.fn((signal: AbortSignal) => {
      observedSignal = signal;
      return pendingTick.promise;
    });

    const loop = new PdfLoop({ tick, onError, timers: harness.timers });
    // Safe to call stop before start
    const unstarted = new PdfLoop({ tick: vi.fn(), onError: vi.fn(), timers: harness.timers });
    await unstarted.stop();

    loop.start();
    harness.fireNext();
    await flushMicrotasks();

    const stop1 = loop.stop();
    const stop2 = loop.stop();
    expect(stop1).toBe(stop2);
    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toBeInstanceOf(PdfCauseError);
    expect((observedSignal?.reason as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");

    pendingTick.reject(observedSignal?.reason);
    await stop1;
    expect(onError).not.toHaveBeenCalled();
    expect(harness.pending()).toHaveLength(0);
  });

  it("cancels pending timer synchronously when stop() is called between ticks", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const loop = new PdfLoop({
      tick: vi.fn(async () => ({ kind: "sleep" as const, delayMs: 2_000 })),
      onError: vi.fn(),
      timers: harness.timers,
    });

    loop.start();
    expect(harness.pending()).toHaveLength(1);
    await loop.stop();
    expect(harness.cancelCount).toBe(1);
    expect(harness.pending()).toHaveLength(0);
  });

  it("allows calling stop() synchronously from inside an active tick without self-deadlock", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    let stopPromise: Promise<void> | undefined;
    const loop: PdfLoop = new PdfLoop({
      tick: async (signal: AbortSignal) => {
        stopPromise = loop.stop();
        expect(signal.aborted).toBe(true);
        return { kind: "continue" };
      },
      onError: vi.fn(),
      timers: harness.timers,
    });

    loop.start();
    harness.fireNext();
    await flushMicrotasks();
    await stopPromise;
    expect(harness.pending()).toHaveLength(0);
  });

  it("keeps stop() pending until a tick finishes when stop() is called synchronously before its first await", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const deferred = createDeferred<void>();
    let stopPromise: Promise<void> | undefined;
    let drained = false;

    const loop: PdfLoop = new PdfLoop({
      tick: async (signal: AbortSignal) => {
        stopPromise = loop.stop().then(() => {
          drained = true;
        });
        expect(signal.aborted).toBe(true);
        await deferred.promise;
        return { kind: "continue" };
      },
      onError: vi.fn(),
      timers: harness.timers,
    });

    loop.start();
    harness.fireNext();
    await flushMicrotasks();
    expect(drained).toBe(false);

    deferred.resolve();
    await stopPromise;
    expect(drained).toBe(true);
    expect(harness.pending()).toHaveLength(0);
  });

  it("PDF_TIMERS.after returns an idempotent cancel function", () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const cancel = PDF_TIMERS.after(25, fn);
      cancel();
      cancel();
      vi.advanceTimersByTime(100);
      expect(fn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

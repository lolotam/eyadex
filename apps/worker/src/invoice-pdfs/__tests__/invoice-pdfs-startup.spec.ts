import { describe, expect, it, vi } from "vitest";

import { createInvoicePdfRuntime } from "../invoice-pdfs.ts";
import {
  fakeDatabase,
  fakeOutbox,
  validPdfDatabaseUrls,
  validPdfEnv,
} from "./pdf-runtime-fixtures.ts";
import {
  createClock,
  createDeferred,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
} from "./pdf-schedule-fixtures.ts";
import { createFakeResources } from "../../__tests__/worker-lifecycle-fixtures.ts";

function setup() {
  const clock = createClock();
  const harness = createFakeTimers(clock);
  const logs = createLogCapture();
  const platform = fakeDatabase();
  const outbox = fakeOutbox();
  const resources = createFakeResources();
  const onRetired = vi.fn();
  const openResources = vi.fn(async (_deps: unknown, _signal: AbortSignal) => resources);
  const runtime = createInvoicePdfRuntime({
    env: validPdfEnv(),
    databaseUrls: validPdfDatabaseUrls(),
    platform,
    outbox,
    ids: { newId: () => "00000000-0000-7000-8000-000000000001" },
    monotonicNow: clock.now,
    wallNow: () => 1_700_000_000_000,
    logger: logs.logger,
    onRetired,
    timers: harness.timers,
    openResources: openResources as never,
  })!;
  return { runtime, harness, logs, platform, outbox, resources, onRetired, openResources };
}

describe("createInvoicePdfRuntime startup races and teardown", () => {
  it("closes resources that finish opening after stop() aborts startup", async () => {
    const { runtime, harness, resources, openResources, platform, outbox } = setup();
    const openDeferred = createDeferred<typeof resources>();
    let capturedSignal!: AbortSignal;
    openResources.mockImplementationOnce((_deps, signal) => {
      capturedSignal = signal;
      return openDeferred.promise;
    });

    const startPromise = runtime.start(new AbortController().signal);
    expect(capturedSignal.aborted).toBe(false);
    const stopPromise = runtime.stop();
    expect(capturedSignal.aborted).toBe(true);

    openDeferred.resolve(resources);
    await Promise.allSettled([startPromise, stopPromise]);
    expect(resources.close).toHaveBeenCalledTimes(1);
    await runtime.close();

    expect(harness.pending()).toEqual([]);
    expect(resources.close).toHaveBeenCalledTimes(1);
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("propagates external abort signal to openResources and refuses activate()", async () => {
    const { runtime, harness, openResources, resources } = setup();
    const controller = new AbortController();
    let capturedSignal!: AbortSignal;
    openResources.mockImplementationOnce(async (_deps, signal) => {
      capturedSignal = signal;
      controller.abort(new Error("external-abort"));
      throw signal.reason;
    });

    await expect(runtime.start(controller.signal)).rejects.toThrow();
    expect(capturedSignal.aborted).toBe(true);
    runtime.activate();
    expect(harness.pending()).toEqual([]);
    expect(resources.close).not.toHaveBeenCalled();
  });

  it("waits for startup settlement during stop() via Promise.allSettled", async () => {
    const { runtime, openResources, resources } = setup();
    const openDeferred = createDeferred<typeof resources>();
    let stopResolved = false;
    openResources.mockReturnValueOnce(openDeferred.promise);

    const startPromise = runtime.start(new AbortController().signal).catch(() => undefined);
    const stopPromise = runtime.stop().then(() => {
      stopResolved = true;
    });

    await flushMicrotasks();
    expect(stopResolved).toBe(false);

    openDeferred.reject(new Error("open-failed-synthetic"));
    await startPromise;
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  it("stops synchronously before close() when caller calls close() without stop()", async () => {
    const { runtime, harness, resources } = setup();
    await runtime.start(new AbortController().signal);
    runtime.activate();
    expect(harness.pending().length).toBeGreaterThanOrEqual(3);

    await runtime.close();
    expect(harness.pending()).toEqual([]);
    expect(resources.close).toHaveBeenCalledTimes(1);
  });

  it("rechecks state after resources.ping() when retirement fires mid-ping", async () => {
    const { runtime, resources } = setup();
    await runtime.start(new AbortController().signal);
    runtime.activate();

    const pingStarted = createDeferred<void>();
    const pingDeferred = createDeferred<void>();
    resources.ping.mockImplementationOnce(() => {
      pingStarted.resolve();
      return pingDeferred.promise;
    });
    const readinessPromise = runtime.readiness();
    await pingStarted.promise;
    await runtime.stop();
    pingDeferred.resolve();
    await expect(readinessPromise).rejects.toThrow();
    await runtime.close();
  });

  it("never calls platform.close or outbox.close on startup failure", async () => {
    const { runtime, openResources, platform, outbox } = setup();
    const boom = new Error("startup-prerequisite-boom");
    openResources.mockRejectedValueOnce(boom);

    await expect(runtime.start(new AbortController().signal)).rejects.toBe(boom);
    await runtime.close();
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("does not clobber stopping state to running if final loop start() stops synchronously during activate()", async () => {
    const clock = createClock();
    const harness = createFakeTimers(clock);
    const logs = createLogCapture();
    const platform = fakeDatabase();
    const outbox = fakeOutbox();
    const resources = createFakeResources();
    const openResources = vi.fn(async (_deps: unknown, _signal: AbortSignal) => resources);
    let callCount = 0;
    const runtime = createInvoicePdfRuntime({
      env: validPdfEnv(),
      databaseUrls: validPdfDatabaseUrls(),
      platform,
      outbox,
      ids: { newId: () => "00000000-0000-7000-8000-000000000001" },
      monotonicNow: clock.now,
      wallNow: () => 1_700_000_000_000,
      logger: logs.logger,
      onRetired: vi.fn(),
      timers: {
        ...harness.timers,
        after(delayMs, run) {
          callCount += 1;
          if (callCount === 3) void runtime.stop();
          return harness.timers.after(delayMs, run);
        },
      },
      openResources: openResources as never,
    })!;

    await runtime.start(new AbortController().signal);
    runtime.activate();
    await expect(runtime.readiness()).rejects.toThrow();
    await runtime.close();
  });
});

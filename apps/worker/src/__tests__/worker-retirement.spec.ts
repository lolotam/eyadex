import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { describe, expect, it, vi } from "vitest";

import {
  createWorkerShutdown,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_WATCHDOG_MS,
} from "../shared/worker-shutdown.ts";
import { createWorker, createWorkerOwnership } from "../worker.ts";
import {
  createDeferred,
  createFakeShutdownTimers,
  createThrowingLogger,
  createWorkerLogCapture,
} from "./worker-lifecycle-fixtures.ts";

describe("worker retirement and SIGTERM races", () => {
  it("retire() alone returns synchronously, arms referenced watchdog, and exits 1", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const stop = vi.fn(async () => undefined);
    const release = vi.fn(async () => undefined);

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: SHUTDOWN_TIMEOUT_MS,
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop,
      closeApplication: async () => undefined,
      release,
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();

    const returned = shutdown.retire();
    expect(returned).toBeUndefined();
    expect(shutdown.stopping).toBe(true);
    expect(shutdown.retired).toBe(true);
    expect(shutdown.signal.aborted).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.anyUnrefd()).toBe(false);

    await Promise.resolve();
    await fakeTimers.advanceBy(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([1]);
    expect(logs.shutdownLines()[0]).toMatchObject({
      signal: "retire",
      msg: "worker shutdown started",
    });
  });

  it("exits 1 when SIGTERM arrives after retire()", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const stopDeferred = createDeferred<void>();

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: SHUTDOWN_TIMEOUT_MS,
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: () => stopDeferred.promise,
      closeApplication: async () => undefined,
      release: async () => undefined,
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();

    shutdown.retire();
    const sigPromise = shutdown.request("SIGTERM");
    stopDeferred.resolve();
    await sigPromise;

    expect(shutdown.retired).toBe(true);
    expect(exits).toEqual([1]);
  });

  it("exits 1 when retire() arrives mid-drain after SIGTERM", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const stopDeferred = createDeferred<void>();

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: SHUTDOWN_TIMEOUT_MS,
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: () => stopDeferred.promise,
      closeApplication: async () => undefined,
      release: async () => undefined,
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();

    const sigPromise = shutdown.request("SIGTERM");
    expect(shutdown.retired).toBe(false);
    shutdown.retire();
    expect(shutdown.retired).toBe(true);
    stopDeferred.resolve();
    await sigPromise;

    expect(exits).toEqual([1]);
  });

  it("exits 1 via watchdog when retire() drain never settles", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const never = createDeferred<void>();

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: SHUTDOWN_TIMEOUT_MS,
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: () => never.promise,
      closeApplication: async () => undefined,
      release: async () => undefined,
      timers: fakeTimers.timers,
    });
    shutdown.retire();
    await fakeTimers.advanceBy(SHUTDOWN_WATCHDOG_MS - 1);
    expect(exits).toEqual([]);
    await fakeTimers.advanceBy(1);
    expect(logs.shutdownLines()).toContainEqual(
      expect.objectContaining({ level: 60, msg: "worker shutdown timed out" }),
    );
    expect(exits).toEqual([1]);
  });

  it("survives a throwing logger during retire() and still exits 1", async () => {
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];

    const shutdown = createWorkerShutdown({
      logger: createThrowingLogger(),
      policy: {
        drainMs: SHUTDOWN_TIMEOUT_MS,
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: async () => undefined,
      closeApplication: async () => undefined,
      release: async () => undefined,
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();

    shutdown.retire();
    await fakeTimers.advanceBy(0);
    expect(shutdown.signal.aborted).toBe(true);
    expect(exits).toEqual([1]);
  });

  it("createWorker proxies close(signal) to injected shutdown synchronously", async () => {
    const logs = createWorkerLogCapture();
    const request = vi.fn(async () => undefined);
    const controller = new AbortController();
    const shutdown = {
      signal: controller.signal,
      stopping: false,
      retired: false,
      install: vi.fn(),
      retire: vi.fn(),
      request,
      startupSettled: vi.fn(),
    };
    const app = await createWorker({ shutdown }, logs.logger);
    await (app.close as (signal?: string) => Promise<void>)("SIGTERM");
    expect(request).toHaveBeenCalledWith("SIGTERM");
  });

  it("createWorkerOwnership invokes Nest rawClose and runs Fastify onClose hook on app.close()", async () => {
    const logs = createWorkerLogCapture();
    const ownership = createWorkerOwnership();
    const ref: { worker?: NestFastifyApplication } = {};
    const shutdown = ownership.supervise({
      logger: logs.logger,
      policy: {
        drainMs: SHUTDOWN_TIMEOUT_MS,
        watchdogMs: SHUTDOWN_WATCHDOG_MS,
        useProcessExit: false,
        exit: vi.fn(),
      },
      application: () => ref.worker,
    });
    const worker = await createWorker({ shutdown }, logs.logger);
    ref.worker = worker;
    let onCloseCalls = 0;
    worker
      .getHttpAdapter()
      .getInstance()
      .addHook("onClose", async () => {
        onCloseCalls += 1;
      });
    shutdown.startupSettled();
    await worker.close();
    expect(onCloseCalls).toBe(1);
  });

  it("does not emit unhandledRejection when stop() rejects before startupSettled()", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const closeApplication = vi.fn(async () => undefined);
    const release = vi.fn(async () => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const shutdown = createWorkerShutdown({
        logger: logs.logger,
        policy: {
          drainMs: SHUTDOWN_TIMEOUT_MS,
          watchdogMs: SHUTDOWN_WATCHDOG_MS,
          useProcessExit: true,
          exit: (code) => exits.push(code),
        },
        stop: () => Promise.reject(new Error("SYNTHETIC_EARLY_STOP_FAIL")),
        closeApplication,
        release,
        timers: fakeTimers.timers,
      });

      const done = shutdown.request("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 25));
      shutdown.startupSettled();
      await done;

      expect(unhandled).toEqual([]);
      expect(closeApplication).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(exits).toEqual([1]);
      expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
        "worker shutdown started",
        "worker shutdown failed",
      ]);
      expect(logs.raw()).not.toContain("SYNTHETIC_EARLY_STOP_FAIL");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

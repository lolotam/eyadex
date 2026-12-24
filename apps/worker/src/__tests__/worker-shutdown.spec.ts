import { describe, expect, it, vi } from "vitest";

import { createWorkerOwnership } from "../worker.ts";
import {
  createWorkerShutdown,
  EXTENDED_SHUTDOWN_TIMEOUT_MS,
  EXTENDED_SHUTDOWN_WATCHDOG_MS,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_WATCHDOG_MS,
} from "../shared/worker-shutdown.ts";
import {
  createDeferred,
  createFakeShutdownTimers,
  createThrowingLogger,
  createWorkerLogCapture,
} from "./worker-lifecycle-fixtures.ts";

const basePolicy = (
  exits: number[],
  drainMs = SHUTDOWN_TIMEOUT_MS,
  watchdogMs = SHUTDOWN_WATCHDOG_MS,
) => ({
  drainMs,
  watchdogMs,
  useProcessExit: true,
  exit: (code: 0 | 1) => exits.push(code),
});

const noop = async () => undefined;

const makeHarness = (
  overrides: {
    drainMs?: number;
    watchdogMs?: number;
    stop?: () => Promise<void>;
    release?: () => Promise<void>;
  } = {},
) => {
  const logs = createWorkerLogCapture();
  const fakeTimers = createFakeShutdownTimers();
  const exits: number[] = [];
  const policy = basePolicy(exits, overrides.drainMs, overrides.watchdogMs);
  const shutdown = createWorkerShutdown({
    logger: logs.logger,
    policy,
    stop: overrides.stop ?? noop,
    closeApplication: noop,
    release: overrides.release ?? noop,
    timers: fakeTimers.timers,
  });
  return { logs, fakeTimers, exits, policy, shutdown };
};

describe("worker-shutdown constants and synchronous latch", () => {
  it("exports exact disabled (30s/45s) and enabled (75s/90s) timeout constants", () => {
    expect(SHUTDOWN_TIMEOUT_MS).toBe(30_000);
    expect(SHUTDOWN_WATCHDOG_MS).toBe(45_000);
    expect(EXTENDED_SHUTDOWN_TIMEOUT_MS).toBe(75_000);
    expect(EXTENDED_SHUTDOWN_WATCHDOG_MS).toBe(90_000);
  });

  it("latches stop synchronously before the first microtask and arms one referenced watchdog", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const order: string[] = [];
    const exits: number[] = [];
    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: basePolicy(exits),
      stop: async () => void order.push("stop"),
      closeApplication: async () => void order.push("closeApp"),
      release: async () => void order.push("release"),
      timers: fakeTimers.timers,
    });

    shutdown.startupSettled();
    const first = shutdown.request("SIGTERM");
    expect(shutdown.stopping).toBe(true);
    expect(shutdown.retired).toBe(false);
    expect(shutdown.signal.aborted).toBe(true);
    expect(order).toEqual(["stop"]);
    expect(fakeTimers.anyUnrefd()).toBe(false);
    expect(logs.shutdownLines()).toHaveLength(1);
    expect(logs.shutdownLines()[0]).toMatchObject({
      signal: "SIGTERM",
      msg: "worker shutdown started",
    });

    const second = shutdown.request("SIGINT");
    expect(second).toBe(first);
    await first;

    expect(order).toEqual(["stop", "closeApp", "release"]);
    expect(exits).toEqual([0]);
    expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
      "worker shutdown started",
      "worker shutdown completed",
    ]);
  });

  it.each([
    ["disabled", SHUTDOWN_TIMEOUT_MS, SHUTDOWN_WATCHDOG_MS],
    ["enabled", EXTENDED_SHUTDOWN_TIMEOUT_MS, EXTENDED_SHUTDOWN_WATCHDOG_MS],
  ])("enforces exact %s drain boundary with hung stop()", async (_label, drainMs, watchdogMs) => {
    const release = vi.fn(noop);
    const stopDeferred = createDeferred<void>();
    const { logs, fakeTimers, exits, shutdown } = makeHarness({
      drainMs,
      watchdogMs,
      stop: () => stopDeferred.promise,
      release,
    });
    shutdown.startupSettled();
    void shutdown.request("SIGTERM");

    await fakeTimers.advanceBy(drainMs - 1);
    expect(logs.shutdownLines().some((l) => l["msg"] === "worker shutdown timed out")).toBe(false);
    expect(exits).toEqual([]);

    await fakeTimers.advanceBy(1);
    expect(logs.shutdownLines()).toContainEqual(
      expect.objectContaining({ level: 50, msg: "worker shutdown timed out" }),
    );
    expect(release).not.toHaveBeenCalled();
    expect(exits).toEqual([1]);
  });

  it.each([
    ["disabled", SHUTDOWN_TIMEOUT_MS, SHUTDOWN_WATCHDOG_MS],
    ["enabled", EXTENDED_SHUTDOWN_TIMEOUT_MS, EXTENDED_SHUTDOWN_WATCHDOG_MS],
  ])(
    "enforces exact %s watchdog boundary without reset on 2nd signal when startup is stuck",
    async (_label, drainMs, watchdogMs) => {
      const stopDeferred = createDeferred<void>();
      const { logs, fakeTimers, exits, shutdown } = makeHarness({
        drainMs,
        watchdogMs,
        stop: () => stopDeferred.promise,
      });
      void shutdown.request("SIGTERM");

      await fakeTimers.advanceBy(20_000);
      void shutdown.request("SIGINT");

      await fakeTimers.advanceBy(watchdogMs - 20_001);
      expect(
        logs
          .shutdownLines()
          .some((l) => l["level"] === 60 && l["msg"] === "worker shutdown timed out"),
      ).toBe(false);
      expect(exits).toEqual([]);

      await fakeTimers.advanceBy(1);
      expect(logs.shutdownLines()).toContainEqual(
        expect.objectContaining({ level: 60, msg: "worker shutdown timed out" }),
      );
      expect(exits).toEqual([1]);
    },
  );

  it("runs closeApplication and release even when stop rejects, sanitizes logs, and exits 1", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const release = vi.fn(async () => undefined);
    const closeApplication = vi.fn(async () => undefined);
    const sentinel = "SYNTHETIC_SECRET_STOP_FAILURE";

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: basePolicy(exits),
      stop: async () => Promise.reject(new Error(sentinel)),
      closeApplication,
      release,
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();
    await shutdown.request("SIGTERM");

    expect(closeApplication).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([1]);
    expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
      "worker shutdown started",
      "worker shutdown failed",
    ]);
    expect(logs.raw()).not.toContain(sentinel);
  });

  it("does not force exit(0) on clean explicit app.close() and survives a throwing logger", async () => {
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const unclean: string[] = [];
    const release = vi.fn(async () => undefined);

    const shutdown = createWorkerShutdown({
      logger: createThrowingLogger(),
      policy: basePolicy(exits),
      stop: noop,
      closeApplication: noop,
      release,
      onUncleanShutdown: (signal) => unclean.push(signal),
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();
    await shutdown.request("app.close()");

    expect(shutdown.stopping).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([]);
    expect(unclean).toEqual([]);
  });

  it("catches sync throw from stop() and still releases and exits 1", async () => {
    const logs = createWorkerLogCapture();
    const fakeTimers = createFakeShutdownTimers();
    const exits: number[] = [];
    const release = vi.fn(async () => undefined);

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: basePolicy(exits),
      stop: () => {
        throw new Error("sync-stop-boom");
      },
      closeApplication: noop,
      release,
      timers: fakeTimers.timers,
    });
    shutdown.startupSettled();
    await shutdown.request("SIGTERM");

    expect(release).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([1]);
    expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
      "worker shutdown started",
      "worker shutdown failed",
    ]);
  });

  it("waits for all loops via allSettled before closing resources in createWorkerOwnership", async () => {
    const logs = createWorkerLogCapture();
    const exits: number[] = [];
    const slowDeferred = createDeferred<void>();
    const fastFail = { stop: vi.fn(async () => Promise.reject(new Error("fast-fail"))) };
    const slowLoop = { stop: vi.fn(() => slowDeferred.promise) };
    const close = vi.fn(async () => undefined);
    const ownership = createWorkerOwnership();
    ownership.keep(fastFail, slowLoop, { close });

    const shutdown = ownership.supervise({
      logger: logs.logger,
      policy: basePolicy(exits),
      application: () => undefined,
    });
    shutdown.startupSettled();
    const done = shutdown.request("SIGTERM");

    expect(slowLoop.stop).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(close).not.toHaveBeenCalled();

    slowDeferred.resolve();
    await done;
    expect(close).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([1]);
  });

  it("does not log completed after drain timeout when stop later resolves", async () => {
    const stopDeferred = createDeferred<void>();
    const { logs, fakeTimers, shutdown } = makeHarness({ stop: () => stopDeferred.promise });
    shutdown.startupSettled();
    const done = shutdown.request("SIGTERM");

    await Promise.resolve();
    await fakeTimers.advanceBy(SHUTDOWN_TIMEOUT_MS);
    stopDeferred.resolve();
    await done;

    expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
      "worker shutdown started",
      "worker shutdown timed out",
    ]);
    expect(fakeTimers.activeCount()).toBe(0);
  });

  it("does not call exit(1) prematurely on startup double-failure when release rejects", async () => {
    const { logs, exits, shutdown } = makeHarness({
      release: async () => Promise.reject(new Error("release-boom")),
    });
    shutdown.startupSettled();
    await shutdown.request("startup");

    expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
      "worker shutdown started",
      "worker shutdown failed",
    ]);
    expect(exits).toEqual([]);
  });
});

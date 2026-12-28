import { describe, expect, it, vi } from "vitest";

import { startWorker } from "../shared/start-worker.ts";
import { createDeferred, createWorkerLogCapture } from "./worker-lifecycle-fixtures.ts";

function createShutdownStub() {
  const controller = new AbortController();
  return {
    controller,
    shutdown: {
      signal: controller.signal,
      get stopping() {
        return controller.signal.aborted;
      },
      retired: false,
      install: vi.fn(),
      retire: vi.fn(),
      request: vi.fn(async () => undefined),
      startupSettled: vi.fn(),
    },
  };
}

describe("startWorker phased startup and abort checks", () => {
  it("runs runtime.start -> exports.start -> listen -> runtime.activate -> loops -> log in exact order", async () => {
    const logs = createWorkerLogCapture();
    const order: string[] = [];
    const { shutdown } = createShutdownStub();

    await startWorker({
      shutdown,
      logger: logs.logger,
      runtime: {
        start: async () => void order.push("runtime.start"),
        activate: () => void order.push("runtime.activate"),
      },
      exportsRuntime: {
        start: async () => void order.push("exports.start"),
        stop: async () => void order.push("exports.stop"),
      },
      listen: async () => void order.push("listen"),
      loops: [
        { start: () => void order.push("loop1.start"), stop: async () => undefined },
        { start: () => void order.push("loop2.start"), stop: async () => undefined },
      ],
    });

    expect(order).toEqual([
      "runtime.start",
      "exports.start",
      "listen",
      "runtime.activate",
      "loop1.start",
      "loop2.start",
    ]);
    expect(shutdown.startupSettled).toHaveBeenCalledTimes(1);
    expect(logs.lines().map((l) => l["msg"])).toEqual(["worker started"]);
  });

  it("refuses to start anything when already aborted and calls startupSettled", async () => {
    const logs = createWorkerLogCapture();
    const { controller, shutdown } = createShutdownStub();
    controller.abort(new Error("pre-aborted"));
    const runtimeStart = vi.fn(async () => undefined);
    const exportsStart = vi.fn(async () => undefined);
    const listen = vi.fn(async () => undefined);
    const loopStart = vi.fn();

    await expect(
      startWorker({
        shutdown,
        logger: logs.logger,
        runtime: { start: runtimeStart, activate: vi.fn() },
        exportsRuntime: { start: exportsStart, stop: vi.fn(async () => undefined) },
        listen,
        loops: [{ start: loopStart, stop: async () => undefined }],
      }),
    ).rejects.toThrow();

    expect(runtimeStart).not.toHaveBeenCalled();
    expect(exportsStart).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(loopStart).not.toHaveBeenCalled();
    expect(shutdown.startupSettled).toHaveBeenCalledTimes(1);
    expect(logs.lines()).toEqual([]);
  });

  it("stops exportsRuntime when abort lands during exportsRuntime.start() and never listens", async () => {
    const logs = createWorkerLogCapture();
    const { controller, shutdown } = createShutdownStub();
    const exportsDeferred = createDeferred<void>();
    const exportsStop = vi.fn(async () => undefined);
    const listen = vi.fn(async () => undefined);
    const activate = vi.fn();

    const promise = startWorker({
      shutdown,
      logger: logs.logger,
      runtime: { start: async () => undefined, activate },
      exportsRuntime: { start: () => exportsDeferred.promise, stop: exportsStop },
      listen,
      loops: [{ start: vi.fn(), stop: async () => undefined }],
    });

    await Promise.resolve();
    controller.abort(new Error("stop-during-exports"));
    exportsDeferred.resolve();

    await expect(promise).rejects.toThrow();
    expect(exportsStop).toHaveBeenCalledTimes(1);
    expect(listen).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(shutdown.startupSettled).toHaveBeenCalledTimes(1);
  });

  it("does not activate or start loops when abort lands during listen()", async () => {
    const logs = createWorkerLogCapture();
    const { controller, shutdown } = createShutdownStub();
    const listenDeferred = createDeferred<void>();
    const activate = vi.fn();
    const loopStart = vi.fn();

    const promise = startWorker({
      shutdown,
      logger: logs.logger,
      runtime: { start: async () => undefined, activate },
      listen: () => listenDeferred.promise,
      loops: [{ start: loopStart, stop: async () => undefined }],
    });

    await Promise.resolve();
    controller.abort(new Error("stop-during-listen"));
    listenDeferred.resolve();

    await expect(promise).rejects.toThrow();
    expect(activate).not.toHaveBeenCalled();
    expect(loopStart).not.toHaveBeenCalled();
    expect(shutdown.startupSettled).toHaveBeenCalledTimes(1);
    expect(logs.lines()).toEqual([]);
  });

  it("calls startupSettled in finally when runtime.start() throws", async () => {
    const logs = createWorkerLogCapture();
    const { shutdown } = createShutdownStub();
    const boom = new Error("runtime-boom");
    const listen = vi.fn(async () => undefined);

    await expect(
      startWorker({
        shutdown,
        logger: logs.logger,
        runtime: {
          start: async () => {
            throw boom;
          },
          activate: vi.fn(),
        },
        listen,
        loops: [],
      }),
    ).rejects.toBe(boom);

    expect(listen).not.toHaveBeenCalled();
    expect(shutdown.startupSettled).toHaveBeenCalledTimes(1);
  });
});

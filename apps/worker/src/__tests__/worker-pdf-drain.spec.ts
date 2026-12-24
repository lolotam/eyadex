import { describe, expect, it, vi } from "vitest";

import { createInvoicePdfRuntime } from "../invoice-pdfs/invoice-pdfs.ts";
import {
  fakeDatabase,
  fakeOutbox,
  validPdfDatabaseUrls,
  validPdfEnv,
} from "../invoice-pdfs/__tests__/pdf-runtime-fixtures.ts";
import {
  createClock,
  createDeferred,
  createFakeTimers,
  flushMicrotasks,
  makeClinicIds,
} from "../invoice-pdfs/__tests__/pdf-schedule-fixtures.ts";
import { startWorker } from "../shared/start-worker.ts";
import {
  createWorkerShutdown,
  EXTENDED_SHUTDOWN_TIMEOUT_MS,
  EXTENDED_SHUTDOWN_WATCHDOG_MS,
} from "../shared/worker-shutdown.ts";
import {
  createFakeResources,
  createFakeShutdownTimers,
  createWorkerLogCapture,
} from "./worker-lifecycle-fixtures.ts";

describe("end-to-end PDF worker drain and supervision", () => {
  it("waits for in-flight PDF execution before closing resources on SIGTERM", async () => {
    const [clinicId] = makeClinicIds(1);
    const clock = createClock();
    const loopTimers = createFakeTimers(clock);
    const shutdownTimers = createFakeShutdownTimers();
    const logs = createWorkerLogCapture();
    const platform = fakeDatabase();
    const outbox = fakeOutbox();
    const resources = createFakeResources();
    const exits: number[] = [];
    const order: string[] = [];
    const executeDeferred = createDeferred<{
      outcome: "published";
      spoolLeftBehind: false;
      uploadLeftUnresolved: false;
    }>();

    resources.finder.page.mockImplementation(async (after: string | null) =>
      after === null ? [clinicId!] : [],
    );
    resources.store.claimNext.mockImplementation(async () => ({
      kind: "claimed" as const,
      job: {
        clinicId: clinicId!,
        jobId: "00000000-0000-7000-8000-000000000010",
        invoiceId: "00000000-0000-7000-8000-000000000020",
        invoiceVersion: 1,
        renderRevision: "typst-v1:1:1:1",
        attempt: 1,
        fence: 1n,
        leaseToken: "00000000-0000-7000-8000-000000000030",
        leaseUntil: new Date(Date.now() + 60_000),
        deadlineAt: new Date(Date.now() + 60_000),
        deadlineRemainingMs: 60_000,
      },
    }));
    resources.execute.mockImplementationOnce(() => executeDeferred.promise);
    resources.close.mockImplementationOnce(async () => {
      order.push("resources.close");
    });

    const retireRef: { current?: () => void } = {};
    const pdf = createInvoicePdfRuntime({
      env: validPdfEnv(),
      databaseUrls: validPdfDatabaseUrls(),
      platform,
      outbox,
      ids: { newId: () => "00000000-0000-7000-8000-000000000001" },
      monotonicNow: clock.now,
      wallNow: () => 1_700_000_000_000,
      logger: logs.logger,
      onRetired: () => retireRef.current?.(),
      timers: loopTimers.timers,
      openResources: (async () => resources) as never,
    })!;

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: EXTENDED_SHUTDOWN_TIMEOUT_MS,
        watchdogMs: EXTENDED_SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: async () => {
        await pdf.stop();
        order.push("pdf.stop");
      },
      closeApplication: async () => {
        order.push("closeApp");
      },
      release: async () => {
        await pdf.close();
        order.push("release");
      },
      timers: shutdownTimers.timers,
    });
    retireRef.current = () => shutdown.retire();

    await startWorker({
      shutdown,
      logger: logs.logger,
      runtime: pdf,
      listen: async () => undefined,
      loops: [],
    });

    loopTimers.fireNext();
    await flushMicrotasks(6);
    expect(resources.execute).toHaveBeenCalledTimes(1);

    const stopPromise = shutdown.request("SIGTERM");
    await flushMicrotasks(4);
    expect(order).toEqual([]);
    expect(resources.close).not.toHaveBeenCalled();

    executeDeferred.resolve({
      outcome: "published",
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    await stopPromise;

    expect(order).toEqual(["pdf.stop", "closeApp", "resources.close", "release"]);
    expect(exits).toEqual([0]);
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("propagates pdf_resource_release_failed into shutdown and exits 1 without leaking raw text", async () => {
    const clock = createClock();
    const loopTimers = createFakeTimers(clock);
    const shutdownTimers = createFakeShutdownTimers();
    const logs = createWorkerLogCapture();
    const resources = createFakeResources();
    const exits: number[] = [];
    const sentinel = "SYNTHETIC_CLOSE_LEAK_TOKEN";

    resources.close.mockRejectedValueOnce(
      Object.assign(new Error("pdf_resource_release_failed"), { cause: new Error(sentinel) }),
    );

    const retireRef: { current?: () => void } = {};
    const pdf = createInvoicePdfRuntime({
      env: validPdfEnv(),
      databaseUrls: validPdfDatabaseUrls(),
      platform: fakeDatabase(),
      outbox: fakeOutbox(),
      ids: { newId: () => "00000000-0000-7000-8000-000000000001" },
      monotonicNow: clock.now,
      wallNow: () => 1_700_000_000_000,
      logger: logs.logger,
      onRetired: () => retireRef.current?.(),
      timers: loopTimers.timers,
      openResources: (async () => resources) as never,
    })!;

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: EXTENDED_SHUTDOWN_TIMEOUT_MS,
        watchdogMs: EXTENDED_SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: () => pdf.stop(),
      closeApplication: async () => undefined,
      release: () => pdf.close(),
      timers: shutdownTimers.timers,
    });
    retireRef.current = () => shutdown.retire();

    await startWorker({
      shutdown,
      logger: logs.logger,
      runtime: pdf,
      listen: async () => undefined,
      loops: [],
    });

    await shutdown.request("SIGTERM");
    expect(exits).toEqual([1]);
    expect(logs.shutdownLines().map((l) => l["msg"])).toEqual([
      "worker shutdown started",
      "worker shutdown failed",
    ]);
    expect(logs.raw()).not.toContain(sentinel);
  });

  it("retires worker and exits 1 on spoolLeftBehind even when SIGTERM races it", async () => {
    const [clinicId] = makeClinicIds(1);
    const clock = createClock();
    const loopTimers = createFakeTimers(clock);
    const shutdownTimers = createFakeShutdownTimers();
    const logs = createWorkerLogCapture();
    const resources = createFakeResources();
    const exits: number[] = [];

    resources.finder.page.mockImplementation(async (after: string | null) =>
      after === null ? [clinicId!] : [],
    );
    resources.store.claimNext.mockImplementation(async () => ({
      kind: "claimed" as const,
      job: {
        clinicId: clinicId!,
        jobId: "00000000-0000-7000-8000-000000000010",
        invoiceId: "00000000-0000-7000-8000-000000000020",
        invoiceVersion: 1,
        renderRevision: "typst-v1:1:1:1",
        attempt: 1,
        fence: 1n,
        leaseToken: "00000000-0000-7000-8000-000000000030",
        leaseUntil: new Date(Date.now() + 60_000),
        deadlineAt: new Date(Date.now() + 60_000),
        deadlineRemainingMs: 60_000,
      },
    }));
    resources.execute.mockResolvedValueOnce({
      outcome: "published",
      spoolLeftBehind: true,
      uploadLeftUnresolved: false,
    });

    const retireRef: { current?: () => void } = {};
    const pdf = createInvoicePdfRuntime({
      env: validPdfEnv(),
      databaseUrls: validPdfDatabaseUrls(),
      platform: fakeDatabase(),
      outbox: fakeOutbox(),
      ids: { newId: () => "00000000-0000-7000-8000-000000000001" },
      monotonicNow: clock.now,
      wallNow: () => 1_700_000_000_000,
      logger: logs.logger,
      onRetired: () => retireRef.current?.(),
      timers: loopTimers.timers,
      openResources: (async () => resources) as never,
    })!;

    const shutdown = createWorkerShutdown({
      logger: logs.logger,
      policy: {
        drainMs: EXTENDED_SHUTDOWN_TIMEOUT_MS,
        watchdogMs: EXTENDED_SHUTDOWN_WATCHDOG_MS,
        useProcessExit: true,
        exit: (code) => exits.push(code),
      },
      stop: () => pdf.stop(),
      closeApplication: async () => undefined,
      release: () => pdf.close(),
      timers: shutdownTimers.timers,
    });
    retireRef.current = () => shutdown.retire();

    await startWorker({
      shutdown,
      logger: logs.logger,
      runtime: pdf,
      listen: async () => undefined,
      loops: [],
    });

    for (let i = 0; i < 20 && !shutdown.retired; i += 1) {
      loopTimers.fireNext();
      await flushMicrotasks(6);
    }
    expect(shutdown.retired).toBe(true);
    await shutdown.request("SIGTERM");
    await shutdownTimers.advanceBy(0);

    expect(exits).toEqual([1]);
    expect(resources.close).toHaveBeenCalledTimes(1);
  });
});

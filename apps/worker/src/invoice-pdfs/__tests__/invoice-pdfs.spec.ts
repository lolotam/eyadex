import { describe, expect, it, vi } from "vitest";
import { ConfigurationError } from "@eyadex/observability";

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
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";
import { createFakeResources } from "../../__tests__/worker-lifecycle-fixtures.ts";

function setup(env: NodeJS.ProcessEnv = validPdfEnv()) {
  const clock = createClock();
  const harness = createFakeTimers(clock);
  const logs = createLogCapture();
  const platform = fakeDatabase();
  const outbox = fakeOutbox();
  const resources = createFakeResources();
  const onRetired = vi.fn();
  const openResources = vi.fn(async (_deps: unknown, _signal: AbortSignal) => resources);
  const runtime = createInvoicePdfRuntime({
    env,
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
  });
  return { runtime, clock, harness, logs, platform, outbox, resources, onRetired, openResources };
}

describe("createInvoicePdfRuntime switch and lifecycle", () => {
  it.each([undefined, "", "false"])(
    "A1 returns null when INVOICE_PDFS_ENABLED is %s without opening resources",
    (value) => {
      const env = { ...validPdfEnv() };
      if (value === undefined) delete env["INVOICE_PDFS_ENABLED"];
      else env["INVOICE_PDFS_ENABLED"] = value;
      const { runtime, openResources } = setup(env);
      expect(runtime).toBeNull();
      expect(openResources).not.toHaveBeenCalled();
    },
  );

  it("A1 throws sanitized ConfigurationError on invalid INVOICE_PDFS_ENABLED", () => {
    const sentinel = "INVALID_PDF_SWITCH_SENTINEL";
    let caught: unknown;
    try {
      setup(validPdfEnv({ INVOICE_PDFS_ENABLED: sentinel }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigurationError);
    expect((caught as ConfigurationError).variables).toEqual(["INVOICE_PDFS_ENABLED"]);
    expect((caught as Error).message).not.toContain(sentinel);
  });

  it("separates start (prepared, no timers) from activate (running) and gates readiness on state and ping", async () => {
    const { runtime, harness, resources, platform, outbox } = setup();
    expect(runtime).not.toBeNull();
    await expect(runtime!.readiness()).rejects.toThrow();

    await runtime!.start(new AbortController().signal);
    expect(harness.pending()).toEqual([]);
    await expect(runtime!.readiness()).rejects.toThrow();

    runtime!.activate();
    expect(harness.pending().length).toBeGreaterThanOrEqual(3);
    await expect(runtime!.readiness()).resolves.toBeUndefined();
    expect(resources.ping).toHaveBeenCalledTimes(1);

    const pingStarted = createDeferred<void>();
    const pingDeferred = createDeferred<void>();
    resources.ping.mockImplementationOnce(() => {
      pingStarted.resolve();
      return pingDeferred.promise;
    });
    const pendingReadiness = runtime!.readiness();
    await pingStarted.promise;
    const stopPromise = runtime!.stop();
    pingDeferred.resolve();
    await expect(pendingReadiness).rejects.toThrow();
    await stopPromise;

    await runtime!.close();
    expect(resources.close).toHaveBeenCalledTimes(1);
    expect(platform.close).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();
  });

  it("retires synchronously on spoolLeftBehind without reporting uploadLeftUnresolved alone as retired", async () => {
    const [clinicId] = makeClinicIds(1);
    const ctx = setup();
    ctx.resources.finder.page.mockImplementation(async (after: string | null) =>
      after === null ? [clinicId!] : [],
    );
    ctx.resources.store.claimNext.mockImplementation(async () => ({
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
    ctx.resources.execute.mockResolvedValueOnce({
      outcome: "published",
      spoolLeftBehind: false,
      uploadLeftUnresolved: true,
    });
    await ctx.runtime!.start(new AbortController().signal);
    ctx.runtime!.activate();
    for (let i = 0; i < 20 && ctx.resources.execute.mock.calls.length < 1; i += 1) {
      ctx.harness.fireNext();
      await flushMicrotasks(6);
    }
    expect(ctx.resources.execute).toHaveBeenCalledTimes(1);
    expect(ctx.onRetired).not.toHaveBeenCalled();
    expect(ctx.logs.lines().some((l) => l["msg"] === "invoice pdf evidence alert")).toBe(true);
    await expect(ctx.runtime!.readiness()).resolves.toBeUndefined();

    ctx.resources.execute.mockResolvedValueOnce({
      outcome: "published",
      spoolLeftBehind: true,
      uploadLeftUnresolved: false,
    });
    for (let i = 0; i < 20 && ctx.resources.execute.mock.calls.length < 2; i += 1) {
      ctx.harness.fireNext();
      await flushMicrotasks(6);
    }
    expect(ctx.resources.execute).toHaveBeenCalledTimes(2);
    expect(ctx.onRetired).toHaveBeenCalledTimes(1);
    expect(ctx.logs.lines().some((l) => l["msg"] === "invoice pdf spool cleanup failed")).toBe(
      true,
    );
    await expect(ctx.runtime!.readiness()).rejects.toThrow();

    await ctx.runtime!.close();
  });

  it("close() normalizes raw resource close errors to pdf_resource_release_failed and shares one promise", async () => {
    const { runtime, resources } = setup();
    await runtime!.start(new AbortController().signal);
    runtime!.activate();
    resources.close.mockRejectedValueOnce(new Error("RAW_CLOSE_SENTINEL"));

    const first = runtime!.close();
    const second = runtime!.close();
    let caught: unknown;
    try {
      await first;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("pdf_resource_release_failed");
    expect((caught as Error).message).not.toContain("RAW_CLOSE_SENTINEL");
    await expect(second).rejects.toBe(caught);
    expect(resources.close).toHaveBeenCalledTimes(1);
  });

  it("does not re-run activate() after stop() and never emits raw error text", async () => {
    const { runtime, harness, logs } = setup();
    await runtime!.start(new AbortController().signal);
    await runtime!.stop();
    runtime!.activate();
    expect(harness.pending()).toEqual([]);
    expect(logs.raw()).not.toContain("synthetic");
  });
});

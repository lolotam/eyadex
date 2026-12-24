import { describe, expect, it, vi } from "vitest";

import { createPdfJobPoller } from "../poll-pdf-jobs.ts";
import {
  createClock,
  createDeferred,
  createFakeFinder,
  createFakeJobStore,
  createFakeRenderer,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
  makeJobResult,
  makeLeasedJob,
} from "./pdf-schedule-fixtures.ts";

describe("createPdfJobPoller retirement and containment", () => {
  it("makes zero claims when renderer.retired is true before claim, logs retired, calls onRetired once synchronously, and stops", async () => {
    const clinics = makeClinicIds(2);
    const clock = createClock(0);
    const harness = createFakeTimers(clock);
    const capture = createLogCapture();
    const store = createFakeJobStore();
    const onRetired = vi.fn();

    const poller = createPdfJobPoller({
      finder: createFakeFinder(clinics),
      renderer: createFakeRenderer(true),
      store,
      execute: vi.fn(async () => makeJobResult()),
      logger: capture.logger,
      monotonicNow: clock.now,
      onRetired,
      timers: harness.timers,
    });

    poller.start();
    harness.fireNext();
    await flushMicrotasks();

    expect(store.claimNext).not.toHaveBeenCalled();
    expect(onRetired).toHaveBeenCalledTimes(1);
    expect(harness.pending()).toHaveLength(0);
    expect(capture.lines().map((l) => l["msg"])).toEqual(["invoice pdf renderer retired"]);
    await poller.stop();
  });

  it.each([
    { label: "published result", kind: "published" as const },
    { label: "failed result", kind: "failed" as const },
    { label: "execute throw", kind: "throw" as const },
  ])(
    "retires once synchronously when renderer.retired becomes true during $label",
    async ({ kind }) => {
      const clinics = makeClinicIds(2);
      const clock = createClock(0);
      const harness = createFakeTimers(clock);
      const capture = createLogCapture();
      const renderer = createFakeRenderer(false);
      const store = createFakeJobStore(async (clinicId) => ({
        kind: "claimed",
        job: makeLeasedJob(clinicId),
      }));
      const onRetired = vi.fn(() => {
        throw new Error("onRetired_throw_ignored");
      });

      const poller = createPdfJobPoller({
        finder: createFakeFinder(clinics),
        renderer,
        store,
        execute: vi.fn(async () => {
          renderer.retired = true;
          if (kind === "throw") throw new Error("render_boom");
          if (kind === "failed") {
            return makeJobResult({
              outcome: "failed",
              code: "store_unavailable",
              logCode: "pdf_renderer_unavailable",
              recorded: true,
            });
          }
          return makeJobResult({ outcome: "published" });
        }),
        logger: capture.logger,
        monotonicNow: clock.now,
        onRetired,
        timers: harness.timers,
      });

      poller.start();
      harness.fireNext();
      await flushMicrotasks();

      expect(store.claimNext).toHaveBeenCalledTimes(1);
      expect(onRetired).toHaveBeenCalledTimes(1);
      expect(harness.pending()).toHaveLength(0);
      expect(capture.lines().some((l) => l["msg"] === "invoice pdf renderer retired")).toBe(true);
      await poller.stop();
    },
  );

  it("calls onRetired once synchronously even when renderer.retired races stop()", async () => {
    const clinics = makeClinicIds(1);
    const clock = createClock(0);
    const harness = createFakeTimers(clock);
    const capture = createLogCapture();
    const renderer = createFakeRenderer(false);
    const gate = createDeferred<void>();
    const onRetired = vi.fn();

    const poller = createPdfJobPoller({
      finder: createFakeFinder(clinics),
      renderer,
      store: createFakeJobStore(async (clinicId) => ({
        kind: "claimed",
        job: makeLeasedJob(clinicId),
      })),
      execute: vi.fn(async () => {
        await gate.promise;
        renderer.retired = true;
        return makeJobResult({ outcome: "published" });
      }),
      logger: capture.logger,
      monotonicNow: clock.now,
      onRetired,
      timers: harness.timers,
    });

    poller.start();
    harness.fireNext();
    await flushMicrotasks();

    const stopping = poller.stop();
    gate.resolve();
    await stopping;

    expect(onRetired).toHaveBeenCalledTimes(1);
    expect(capture.lines().some((l) => l["msg"] === "invoice pdf renderer retired")).toBe(true);
  });

  it.each([
    { outcome: "published" as const, expectedEvent: "invoice pdf job completed" },
    { outcome: "failed" as const, expectedEvent: "invoice pdf job failed" },
  ])(
    "stops claiming and calls onRetired once on spoolLeftBehind === true with $outcome without altering outcome",
    async ({ outcome, expectedEvent }) => {
      const clinics = makeClinicIds(2);
      const clock = createClock(0);
      const harness = createFakeTimers(clock);
      const capture = createLogCapture();
      const onRetired = vi.fn();
      const store = createFakeJobStore(async (clinicId) => ({
        kind: "claimed",
        job: makeLeasedJob(clinicId),
      }));

      const poller = createPdfJobPoller({
        finder: createFakeFinder(clinics),
        renderer: createFakeRenderer(false),
        store,
        execute: vi.fn(async () =>
          outcome === "published"
            ? makeJobResult({ outcome: "published", spoolLeftBehind: true })
            : makeJobResult({
                outcome: "failed",
                code: "store_unavailable",
                logCode: null,
                recorded: true,
                spoolLeftBehind: true,
              }),
        ),
        logger: capture.logger,
        monotonicNow: clock.now,
        onRetired,
        timers: harness.timers,
      });

      poller.start();
      harness.fireNext();
      await flushMicrotasks();

      expect(store.claimNext).toHaveBeenCalledTimes(1);
      expect(onRetired).toHaveBeenCalledTimes(1);
      expect(harness.pending()).toHaveLength(0);

      const messages = capture.lines().map((l) => l["msg"]);
      expect(messages).toEqual([expectedEvent, "invoice pdf spool cleanup failed"]);
      expect(capture.lines()[0]?.["invoicePdf"]).toMatchObject({
        outcome,
        spoolLeftBehind: true,
      });
      await poller.stop();
    },
  );

  it("passes an aborted signal into execute when stop() arrives during claimNext without starting a second claim", async () => {
    const clinics = makeClinicIds(2);
    const clock = createClock(0);
    const harness = createFakeTimers(clock);
    const claimGate = createDeferred<{ kind: "claimed"; job: ReturnType<typeof makeLeasedJob> }>();
    const store = createFakeJobStore(() => claimGate.promise);
    let signalInExecute: AbortSignal | undefined;

    const poller = createPdfJobPoller({
      finder: createFakeFinder(clinics),
      renderer: createFakeRenderer(false),
      store,
      execute: vi.fn(async (_job, _renderer, signal) => {
        signalInExecute = signal;
        return makeJobResult({ outcome: "lease_lost" });
      }),
      logger: createLogCapture().logger,
      monotonicNow: clock.now,
      onRetired: vi.fn(),
      timers: harness.timers,
    });

    poller.start();
    harness.fireNext();
    await flushMicrotasks();

    const stopping = poller.stop();
    claimGate.resolve({ kind: "claimed", job: makeLeasedJob(clinics[0]!) });
    await stopping;

    expect(signalInExecute?.aborted).toBe(true);
    expect(store.claimNext).toHaveBeenCalledTimes(1);
    expect(harness.pending()).toHaveLength(0);
  });
});

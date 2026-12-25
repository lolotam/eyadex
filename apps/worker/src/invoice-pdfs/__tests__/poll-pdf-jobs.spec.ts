import { describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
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

function setupPoller(options: {
  clinics?: readonly string[];
  finder?: ReturnType<typeof createFakeFinder>;
  renderer?: ReturnType<typeof createFakeRenderer>;
  store?: ReturnType<typeof createFakeJobStore>;
  execute?: ReturnType<typeof vi.fn>;
  clock?: ReturnType<typeof createClock>;
  onRetired?: ReturnType<typeof vi.fn>;
}) {
  const clock = options.clock ?? createClock(0);
  const harness = createFakeTimers(clock);
  const capture = createLogCapture();
  const renderer = options.renderer ?? createFakeRenderer();
  const store = options.store ?? createFakeJobStore();
  const execute = options.execute ?? vi.fn(async () => makeJobResult({ outcome: "published" }));
  const onRetired = options.onRetired ?? vi.fn();
  const finder = options.finder ?? createFakeFinder(options.clinics ?? makeClinicIds(2));
  const poller = createPdfJobPoller({
    finder,
    renderer,
    store,
    execute: execute as never,
    logger: capture.logger,
    monotonicNow: clock.now,
    onRetired: onRetired as never,
    timers: harness.timers,
  });
  return { clock, harness, capture, renderer, store, execute, onRetired, finder, poller };
}

async function runTick(ctx: ReturnType<typeof setupPoller>, turns = 1) {
  ctx.poller.start();
  for (let i = 0; i < turns; i += 1) {
    ctx.harness.fireNext();
    await flushMicrotasks();
  }
}

describe("createPdfJobPoller", () => {
  it("runs single-slot via runNextPdfJob and yields 10 ms after processed with exact durationMs", async () => {
    const clinics = makeClinicIds(2);
    const clock = createClock(100);
    const ctx = setupPoller({
      clinics,
      clock,
      store: createFakeJobStore(async (id) =>
        id === clinics[0] ? { kind: "claimed", job: makeLeasedJob(id) } : { kind: "empty" },
      ),
      execute: vi.fn(async () => {
        clock.advance(37.9);
        return makeJobResult({ outcome: "published" });
      }),
    });
    await runTick(ctx);
    expect(ctx.store.claimNext).toHaveBeenCalledTimes(1);
    expect(ctx.execute).toHaveBeenCalledTimes(1);
    expect(ctx.harness.delays).toEqual([0, 10]);
    expect(ctx.capture.lines()[0]?.["msg"]).toBe("invoice pdf job completed");
    expect(ctx.capture.lines()[0]?.["invoicePdf"]).toEqual({
      outcome: "published",
      durationMs: 37,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
      capped: false,
    });
    await ctx.poller.stop();
  });

  it("caps visits at PDF_POLL_BUDGET_MS (250 ms) and preserves next unvisited clinic", async () => {
    const clinics = makeClinicIds(10);
    const clock = createClock(0);
    const visited: string[] = [];
    const ctx = setupPoller({
      clinics,
      clock,
      store: createFakeJobStore(async (id) => {
        visited.push(id);
        clock.advance(100);
        return { kind: "empty" };
      }),
    });
    await runTick(ctx);
    expect(visited).toEqual(clinics.slice(0, 3));
    expect(ctx.harness.delays).toEqual([0, 10]);
    await runTick(ctx);
    expect(visited[3]).toBe(clinics[3]);
    await ctx.poller.stop();
  });

  it("caps visits at PDF_POLL_MAX_VISITS (100) and preserves next unvisited clinic", async () => {
    const clinics = makeClinicIds(105);
    const visited: string[] = [];
    const ctx = setupPoller({
      clinics,
      store: createFakeJobStore(async (id) => {
        visited.push(id);
        return { kind: "empty" };
      }),
    });
    await runTick(ctx);
    expect(visited).toHaveLength(100);
    expect(ctx.harness.delays).toEqual([0, 10]);
    await runTick(ctx);
    expect(visited[100]).toBe(clinics[100]);
    await ctx.poller.stop();
  });

  it("paginates fairly past 25 clinics with a continuously busy clinic", async () => {
    const clinics = makeClinicIds(28);
    const claimed: string[] = [];
    const ctx = setupPoller({
      clinics,
      store: createFakeJobStore(async (id) =>
        id === clinics[0] || id === clinics[26]
          ? { kind: "claimed", job: makeLeasedJob(id) }
          : { kind: "empty" },
      ),
      execute: vi.fn(async (job) => {
        claimed.push(job.clinicId);
        return makeJobResult({ outcome: "published" });
      }),
    });
    await runTick(ctx, 2);
    expect(claimed).toEqual([clinics[0], clinics[26]]);
    await ctx.poller.stop();
  });

  it("keeps cursor and sleeps 250 ms when runNextPdfJob observes busy", async () => {
    const clinics = makeClinicIds(2);
    const renderer = createFakeRenderer();
    const inFlight = createDeferred<void>();
    const blocker = setupPoller({
      clinics: [clinics[0]!],
      renderer,
      store: createFakeJobStore(async (id) => ({ kind: "claimed", job: makeLeasedJob(id) })),
      execute: vi.fn(async () => {
        await inFlight.promise;
        return makeJobResult();
      }),
    });
    const waiter = setupPoller({ clinics, renderer });
    await runTick(blocker);
    await runTick(waiter);
    expect(waiter.store.claimNext).not.toHaveBeenCalled();
    expect(waiter.harness.pending().some((t) => t.delayMs === 250)).toBe(true);
    inFlight.resolve();
    await blocker.poller.stop();
    await runTick(waiter);
    expect(waiter.store.claimNext).toHaveBeenNthCalledWith(1, clinics[0]);
    await waiter.poller.stop();
  });

  it("advances past claimNext throw, logs poll failed, and continues to healthy clinic", async () => {
    const clinics = makeClinicIds(2);
    const ctx = setupPoller({
      clinics,
      store: createFakeJobStore(async (id) => {
        if (id === clinics[0]) throw new PdfCauseError("pdf_db_unavailable");
        return { kind: "claimed", job: makeLeasedJob(id) };
      }),
    });
    await runTick(ctx);
    expect(ctx.store.claimNext).toHaveBeenCalledTimes(2);
    expect(ctx.capture.lines().map((l) => l["msg"])).toEqual([
      "invoice pdf poll failed",
      "invoice pdf job completed",
    ]);
    await ctx.poller.stop();
  });

  it("advances on execute throw, logs job failed, and ends tick without a second claim", async () => {
    const clinics = makeClinicIds(2);
    const ctx = setupPoller({
      clinics,
      store: createFakeJobStore(async (id) => ({ kind: "claimed", job: makeLeasedJob(id) })),
      execute: vi.fn(async () => {
        throw new Error("raw_execute_boom");
      }),
    });
    await runTick(ctx);
    expect(ctx.store.claimNext).toHaveBeenCalledTimes(1);
    expect(ctx.capture.raw()).not.toContain("raw_execute_boom");
    expect(ctx.capture.lines()[0]?.["msg"]).toBe("invoice pdf job failed");
    expect(ctx.harness.delays).toEqual([0, 10]);
    await runTick(ctx);
    expect(ctx.store.claimNext).toHaveBeenLastCalledWith(clinics[1]);
    await ctx.poller.stop();
  });

  it("backs off on finder.page throw, handles wrapped idle/all-failed/worked, and alerts on uploadLeftUnresolved", async () => {
    const clinics = makeClinicIds(2);
    const throwDb = async () => {
      throw new PdfCauseError("pdf_db_unavailable");
    };
    const failFinder = setupPoller({ finder: createFakeFinder(throwDb) });
    await runTick(failFinder);
    expect(failFinder.harness.delays).toEqual([0, 1_000]);
    expect(failFinder.capture.lines()[0]?.["msg"]).toBe("invoice pdf poll failed");
    await failFinder.poller.stop();

    const idle = setupPoller({ clinics });
    await runTick(idle);
    expect(idle.harness.delays).toEqual([0, 2_000]);
    await idle.poller.stop();

    const failAll = setupPoller({ clinics, store: createFakeJobStore(throwDb) });
    await runTick(failAll);
    expect(failAll.harness.delays).toEqual([0, 1_000]);
    await failAll.poller.stop();

    let firstClaim = true;
    const workedWrap = setupPoller({
      clinics,
      store: createFakeJobStore(async (id) => {
        if (firstClaim && id === clinics[0]) {
          firstClaim = false;
          return { kind: "claimed", job: makeLeasedJob(id) };
        }
        return { kind: "empty" };
      }),
    });
    await runTick(workedWrap, 2);
    expect(workedWrap.harness.delays).toEqual([0, 10, 10]);
    await workedWrap.poller.stop();

    const alert = setupPoller({
      clinics,
      store: createFakeJobStore(async (id) => ({ kind: "claimed", job: makeLeasedJob(id) })),
      execute: vi.fn(async () =>
        makeJobResult({
          outcome: "failed",
          code: "store_unavailable",
          logCode: null,
          recorded: true,
          uploadLeftUnresolved: true,
        }),
      ),
    });
    await runTick(alert);
    expect(alert.onRetired).not.toHaveBeenCalled();
    expect(alert.capture.lines().map((l) => l["msg"])).toEqual([
      "invoice pdf job failed",
      "invoice pdf evidence alert",
    ]);
    await alert.poller.stop();
  });

  it("escalates backoff across multi-tick all-failed cycles and resets only after a non-failed cycle", async () => {
    let shouldFail = true;
    const ctx = setupPoller({
      clinics: makeClinicIds(101),
      store: createFakeJobStore(async () => {
        if (shouldFail) throw new PdfCauseError("pdf_db_unavailable");
        return { kind: "empty" };
      }),
    });
    await runTick(ctx, 14);
    expect(ctx.harness.delays).toEqual([
      0, 10, 1_000, 10, 2_000, 10, 4_000, 10, 8_000, 10, 16_000, 10, 30_000, 10, 30_000,
    ]);
    shouldFail = false;
    await runTick(ctx, 2);
    shouldFail = true;
    await runTick(ctx, 2);
    expect(ctx.harness.delays.slice(-4)).toEqual([10, 2_000, 10, 1_000]);
    await ctx.poller.stop();
  });
});

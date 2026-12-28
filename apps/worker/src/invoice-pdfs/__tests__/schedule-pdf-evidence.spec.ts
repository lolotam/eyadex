import { describe, expect, it, vi } from "vitest";

import {
  concludeEvidenceLaneCycle,
  createPdfEvidenceLane,
  PDF_EVIDENCE_LANES,
} from "../pdf-evidence-lane.ts";
import {
  PDF_EVIDENCE_INTERVAL_MS,
  PDF_EVIDENCE_VISIT_MS,
  PDF_PROBE_INTERVAL_MS,
  PDF_RETRY_DELAYS_MS,
} from "../pdf-schedule-policy.ts";
import type { PdfClinicFinder } from "../ports/pdf-clinic-finder.ts";
import type { PdfEvidenceProbeStore } from "../ports/pdf-evidence-probes.ts";
import type { PdfScanCategory, PdfScanPage } from "../scan-pdf-evidence.ts";
import { createPdfEvidenceScheduler } from "../schedule-pdf-evidence.ts";
import type { PdfSweepCategory, PdfSweepPage } from "../sweep-pdf-evidence.ts";
import {
  createClock,
  createDeferred,
  createFakeFinder,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";

const zeroReport = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
const SWEEP_KEYS = [
  "expired",
  "anomalies",
  "jobsVisited",
  "deleted",
  "stillPresent",
  "storeFailed",
  "rechecked",
  "markersCleared",
  "markersMoved",
] as const;
const SCAN_KEYS = ["found", "markersRestored", ...SWEEP_KEYS.slice(1)] as const;
const emptySweepPage = (o: Partial<PdfSweepPage> = {}): PdfSweepPage => ({
  listed: 0,
  more: false,
  report: zeroReport(SWEEP_KEYS),
  ...o,
});
const emptyScanPage = (o: Partial<PdfScanPage> = {}): PdfScanPage => ({
  listed: 0,
  more: false,
  report: zeroReport(SCAN_KEYS),
  ...o,
});
const zeroProbe = async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 });
const emptyProbes = (): PdfEvidenceProbeStore => ({
  overview: vi.fn(async () => ({ unproven: 0, oldestUnprovenAt: null })),
  probe: vi.fn(zeroProbe),
});

function setup(opts: {
  finder: PdfClinicFinder;
  clockStart?: number;
  sweepPage?: (clinicId: string, cat: PdfSweepCategory) => Promise<PdfSweepPage>;
  scanPage?: (clinicId: string, cat: PdfScanCategory) => Promise<PdfScanPage>;
  probes?: PdfEvidenceProbeStore;
}) {
  const clock = createClock(opts.clockStart ?? 0);
  const timers = createFakeTimers(clock);
  const capture = createLogCapture();
  const scheduler = createPdfEvidenceScheduler({
    finder: opts.finder,
    sweep: { sweepPage: vi.fn(opts.sweepPage ?? (async () => emptySweepPage())) },
    scan: { scanPage: vi.fn(opts.scanPage ?? (async () => emptyScanPage())) },
    probes: opts.probes ?? emptyProbes(),
    logger: capture.logger,
    monotonicNow: clock.now,
    wallNow: () => 2_000,
    timers: timers.timers,
  });
  return { clock, timers, capture, scheduler };
}

async function fire(timers: ReturnType<typeof createFakeTimers>, n: number) {
  for (let i = 0; i < n; i += 1) {
    timers.fireNext();
    await flushMicrotasks();
  }
}

describe("schedule-pdf-evidence", () => {
  it("visits all 10 lanes in fixed round-robin order and sleeps minDueAt rounded up", async () => {
    const order: string[] = [];
    const { clock, timers, capture, scheduler } = setup({
      finder: createFakeFinder(makeClinicIds(1)),
      clockStart: 1000.2,
      sweepPage: async (_c, cat) => {
        order.push(cat);
        return emptySweepPage();
      },
      scanPage: async (_c, cat) => {
        order.push(cat);
        return emptyScanPage();
      },
      probes: {
        overview: vi.fn(async () => {
          order.push("probe");
          clock.advance(0.4);
          return { unproven: 0, oldestUnprovenAt: null };
        }),
        probe: vi.fn(zeroProbe),
      },
    });
    scheduler.start();
    await fire(timers, 20);
    expect(order).toEqual(PDF_EVIDENCE_LANES);
    const done = capture
      .lines()
      .filter((l) => /invoice pdf (sweep|scan) completed/.test(String(l["msg"])));
    expect(done).toHaveLength(0);
    const pending = timers.pending();
    expect(pending).toHaveLength(1);
    const expectedMinDueAt = 1000.2 + PDF_EVIDENCE_INTERVAL_MS;
    expect(pending[0]!.delayMs).toBe(Math.ceil(expectedMinDueAt - clock.now()));
    await scheduler.stop();
  });

  it("handles immediate catch-up on progress and alerts without hot loop on zero progress or storeFailed", async () => {
    let expiryCalls = 0;
    const { timers, capture, scheduler } = setup({
      finder: createFakeFinder(makeClinicIds(1)),
      sweepPage: async (_c, cat) => {
        if (cat !== "expiry") return emptySweepPage();
        expiryCalls += 1;
        if (expiryCalls === 1) {
          return emptySweepPage({
            listed: 20,
            more: true,
            report: { ...emptySweepPage().report, expired: 1 },
          });
        }
        return emptySweepPage({ listed: 20, more: true });
      },
    });

    scheduler.start();
    await fire(timers, 22);
    expect(expiryCalls).toBe(2);
    const pending = timers.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.delayMs).toBeGreaterThanOrEqual(PDF_EVIDENCE_INTERVAL_MS - 1_000);
    const alerts = capture.lines().filter((l) => l["msg"] === "invoice pdf evidence alert");
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(alerts[0]?.["invoicePdf"]).toMatchObject({ category: "expiry", more: true });
    await scheduler.stop();

    const sf = setup({
      finder: createFakeFinder(makeClinicIds(1)),
      sweepPage: async (_c, cat) =>
        cat === "expiry"
          ? emptySweepPage({
              listed: 20,
              more: true,
              report: { ...emptySweepPage().report, deleted: 1, storeFailed: 1 },
            })
          : emptySweepPage(),
    });
    sf.scheduler.start();
    await fire(sf.timers, 20);
    expect(sf.timers.pending()[0]?.delayMs).toBeGreaterThanOrEqual(
      PDF_EVIDENCE_INTERVAL_MS - 1_000,
    );
    expect(sf.capture.lines().some((l) => l["msg"] === "invoice pdf evidence alert")).toBe(true);
    await sf.scheduler.stop();
  });

  it("avoids missed-schedule pileup when cycle took longer than intervalMs", async () => {
    let probeCalls = 0;
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    const scheduler = createPdfEvidenceScheduler({
      finder: createFakeFinder(makeClinicIds(1)),
      sweep: { sweepPage: vi.fn(async () => emptySweepPage()) },
      scan: { scanPage: vi.fn(async () => emptyScanPage()) },
      probes: {
        overview: vi.fn(async () => {
          probeCalls += 1;
          clock.advance(PDF_PROBE_INTERVAL_MS + 5_000);
          return { unproven: 0, oldestUnprovenAt: null };
        }),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      logger: capture.logger,
      monotonicNow: clock.now,
      wallNow: () => 0,
      timers: timers.timers,
    });

    scheduler.start();
    await fire(timers, 20);
    expect(probeCalls).toBe(1);
    expect(capture.lines().find((l) => l["msg"] === "invoice pdf probe completed")).toBeDefined();
    await scheduler.stop();
    const probeLane = createPdfEvidenceLane("probe", createFakeFinder([]), 0);
    probeLane.succeeded = 1;
    concludeEvidenceLaneCycle(probeLane, PDF_PROBE_INTERVAL_MS + 5_000);
    expect(probeLane.dueAt).toBe(PDF_PROBE_INTERVAL_MS + 5_000);
  });

  it("keeps independent cursors and backs off only the failing lane on finder.page errors", async () => {
    const clinics = makeClinicIds(2);
    let finderCalls = 0;
    const sweepCats: string[] = [];
    const finder = createFakeFinder(async (after, limit) => {
      finderCalls += 1;
      if (finderCalls === 1) throw new Error("finder_boom");
      const start = after === null ? 0 : clinics.findIndex((id) => id > after);
      if (start === -1) return [];
      return clinics.slice(start, start + limit);
    });
    const { timers, capture, scheduler } = setup({
      finder,
      sweepPage: async (_c, cat) => {
        sweepCats.push(cat);
        return emptySweepPage();
      },
    });

    scheduler.start();
    timers.fireNext();
    await flushMicrotasks();
    timers.fireNext();
    await flushMicrotasks();

    expect(sweepCats).toEqual(["jobs"]);
    const failed = capture.lines().find((l) => l["msg"] === "invoice pdf sweep failed");
    expect(failed?.["invoicePdf"]).toMatchObject({ category: "expiry" });
    await scheduler.stop();
  });

  it("enforces single-flight ticks and escalates expiry backoff across 3 all-failed cycles then recovers", async () => {
    const clinics = makeClinicIds(2);
    const inFlight = createDeferred<PdfSweepPage>();
    let active = 0;
    let maxActive = 0;
    let expiryCycles = 0;
    let expiryCalls = 0;
    const expiryCycleStarts: number[] = [];
    const { clock, timers, scheduler } = setup({
      finder: createFakeFinder(clinics),
      sweepPage: async (clinicId, cat) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          if (cat !== "expiry") return emptySweepPage();
          expiryCalls += 1;
          if (clinicId === clinics[0]) {
            expiryCycles += 1;
            expiryCycleStarts.push(clock.now());
          }
          if (expiryCalls === 1) return await inFlight.promise;
          if (expiryCycles <= 3) throw new Error("expiry_all_failed");
          return emptySweepPage();
        } finally {
          active -= 1;
        }
      },
    });

    scheduler.start();
    timers.fireNext();
    await flushMicrotasks();
    const pendingDuringVisit = timers.pending();
    expect(pendingDuringVisit).toHaveLength(1);
    expect(pendingDuringVisit[0]!.delayMs).toBe(PDF_EVIDENCE_VISIT_MS);

    inFlight.reject(new Error("first_fail"));
    await flushMicrotasks();
    expect(maxActive).toBe(1);

    for (let i = 0; i < 80 && expiryCycles < 4; i += 1) {
      if (!timers.fireNext()) break;
      await flushMicrotasks();
    }
    expect(expiryCycles).toBe(4);
    const deltas = [0, 1, 2].map((i) => expiryCycleStarts[i + 1]! - expiryCycleStarts[i]!);
    deltas.forEach((delta, i) => expect(delta).toBeGreaterThanOrEqual(PDF_RETRY_DELAYS_MS[i]!));
    // After cycle 4 succeeds, cycle 5 starts at least PDF_EVIDENCE_INTERVAL_MS later
    for (let i = 0; i < 160 && expiryCycles < 5; i += 1) {
      if (!timers.fireNext()) break;
      await flushMicrotasks();
    }
    expect(expiryCycles).toBe(5);
    expect(expiryCycleStarts[4]! - expiryCycleStarts[3]!).toBeGreaterThanOrEqual(
      PDF_EVIDENCE_INTERVAL_MS,
    );
    await scheduler.stop();
  });
});

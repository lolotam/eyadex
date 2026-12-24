import { describe, expect, it, vi } from "vitest";

import { PDF_FIRST_SWEEP_TARGET_MS } from "../pdf-schedule-policy.ts";
import type { PdfScanPage } from "../scan-pdf-evidence.ts";
import { createPdfEvidenceScheduler } from "../schedule-pdf-evidence.ts";
import type { PdfSweepPage } from "../sweep-pdf-evidence.ts";
import {
  createClock,
  createFakeFinder,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";

interface DelayScenario {
  readonly clinicCount: number;
  readonly perVisitMs: number;
  readonly backlogJobsAhead?: number;
  readonly storeFailure?: boolean;
  readonly targetClinicIndex?: number;
  readonly failingClinicIndices?: readonly number[];
  readonly busyClinicIndices?: readonly number[];
  readonly suspendedClinicIndices?: readonly number[];
}

interface DelayMetrics {
  readonly maxFirstSweepDelayMs: number;
  readonly reached: boolean;
  readonly turns: number;
  readonly jobsPages: number;
  readonly backoffs: number;
  readonly perCategoryPages: Record<string, number>;
  readonly exceededTarget: boolean;
}

function emptySweep(overrides: Partial<PdfSweepPage> = {}): PdfSweepPage {
  return {
    listed: 0,
    more: false,
    report: {
      expired: 0,
      anomalies: 0,
      jobsVisited: 0,
      deleted: 0,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 0,
      markersCleared: 0,
      markersMoved: 0,
    },
    ...overrides,
  };
}

function emptyScan(): PdfScanPage {
  return {
    listed: 0,
    more: false,
    report: {
      found: 0,
      jobsVisited: 0,
      anomalies: 0,
      deleted: 0,
      stillPresent: 0,
      storeFailed: 0,
      rechecked: 0,
      markersCleared: 0,
      markersMoved: 0,
      markersRestored: 0,
    },
  };
}

async function runFirstSweepDelay(scenario: DelayScenario): Promise<DelayMetrics> {
  const clinics = makeClinicIds(scenario.clinicCount);
  const clock = createClock(0);
  const timers = createFakeTimers(clock);
  const capture = createLogCapture();
  const targetIndex = scenario.targetClinicIndex ?? Math.max(0, scenario.clinicCount - 1);
  const targetClinic = clinics[targetIndex];
  const failingSet = new Set((scenario.failingClinicIndices ?? []).map((i) => clinics[i]));
  const busySet = new Set((scenario.busyClinicIndices ?? []).map((i) => clinics[i]));
  const suspendedSet = new Set((scenario.suspendedClinicIndices ?? []).map((i) => clinics[i]));
  let dueAt: number | undefined;
  let firstAttemptAt: number | undefined;
  let remainingAhead = scenario.backlogJobsAhead ?? 0;
  let turns = 0;
  let jobsPages = 0;
  let backoffs = 0;
  let passedTargetOnce = false;
  const perCategoryPages: Record<string, number> = {};
  const countCategory = (cat: string) => {
    perCategoryPages[cat] = (perCategoryPages[cat] ?? 0) + 1;
  };

  const scheduler = createPdfEvidenceScheduler({
    finder: createFakeFinder(clinics),
    sweep: {
      sweepPage: vi.fn(async (clinicId, cat) => {
        countCategory(cat);
        clock.advance(scenario.perVisitMs);
        if (failingSet.has(clinicId)) {
          backoffs += 1;
          throw new Error("clinic_visit_failed");
        }
        if (busySet.has(clinicId)) {
          if (cat === "expiry") {
            return emptySweep({
              listed: 20,
              more: true,
              report: { ...emptySweep().report, expired: 20 },
            });
          }
          return emptySweep({
            listed: 20,
            more: true,
            report: { ...emptySweep().report, jobsVisited: 20, deleted: 20 },
          });
        }
        if (cat === "jobs") {
          jobsPages += 1;
          if (clinicId === targetClinic && !passedTargetOnce) {
            passedTargetOnce = true;
            dueAt = clock.now();
            return emptySweep();
          }
          if (clinicId === targetClinic && dueAt !== undefined) {
            if (remainingAhead > 0) {
              const consumed = Math.min(20, remainingAhead);
              remainingAhead -= consumed;
              return emptySweep({
                listed: 20,
                more: true,
                report: { ...emptySweep().report, jobsVisited: consumed, deleted: consumed },
              });
            }
            if (firstAttemptAt === undefined) firstAttemptAt = clock.now();
            return emptySweep({
              listed: 1,
              more: false,
              report: { ...emptySweep().report, jobsVisited: 1, deleted: 1 },
            });
          }
          if (suspendedSet.has(clinicId)) {
            return emptySweep({
              listed: 1,
              more: false,
              report: { ...emptySweep().report, jobsVisited: 1, markersCleared: 1 },
            });
          }
          if (scenario.storeFailure) {
            backoffs += 1;
            return emptySweep({
              listed: 1,
              more: false,
              report: { ...emptySweep().report, storeFailed: 1 },
            });
          }
        }
        return emptySweep();
      }),
    },
    scan: {
      scanPage: vi.fn(async (_clinicId, cat) => {
        countCategory(cat);
        clock.advance(scenario.perVisitMs);
        return emptyScan();
      }),
    },
    probes: {
      overview: vi.fn(async () => {
        countCategory("probe");
        clock.advance(scenario.perVisitMs);
        return { unproven: 0, oldestUnprovenAt: null };
      }),
      probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
    },
    logger: capture.logger,
    monotonicNow: clock.now,
    wallNow: () => clock.now(),
    timers: timers.timers,
  });

  scheduler.start();
  const maxTurns =
    scenario.clinicCount === 0
      ? 30
      : Math.max(
          500,
          scenario.clinicCount * 15 * (Math.ceil((scenario.backlogJobsAhead ?? 0) / 20) + 3),
        );
  while (turns < maxTurns && firstAttemptAt === undefined) {
    if (!timers.fireNext()) break;
    turns += 1;
    await flushMicrotasks(1);
    if (scenario.clinicCount === 0 && turns >= 25) break;
  }
  await scheduler.stop();

  const reached = dueAt !== undefined && firstAttemptAt !== undefined;
  const delay = reached ? firstAttemptAt! - dueAt! : 0;
  return {
    maxFirstSweepDelayMs: delay,
    reached,
    turns,
    jobsPages,
    backoffs,
    perCategoryPages,
    exceededTarget: delay > PDF_FIRST_SWEEP_TARGET_MS,
  };
}

describe("pdf-first-sweep-delay (A2.12)", () => {
  it("handles 0, 1, 25, 26, and 100 clinics well within PDF_FIRST_SWEEP_TARGET_MS", async () => {
    for (const clinicCount of [0, 1, 25, 26, 100]) {
      const result = await runFirstSweepDelay({ clinicCount, perVisitMs: 5 });
      if (clinicCount > 0) expect(result.reached).toBe(true);
      expect(result.exceededTarget).toBe(false);
      expect(result.maxFirstSweepDelayMs).toBeLessThanOrEqual(PDF_FIRST_SWEEP_TARGET_MS);
    }
  });

  it("handles page and cycle boundary targetClinicIndex values (0, 24, 25)", async () => {
    for (const targetClinicIndex of [0, 24, 25]) {
      const result = await runFirstSweepDelay({
        clinicCount: 30,
        perVisitMs: 5,
        targetClinicIndex,
      });
      expect(result.reached).toBe(true);
      expect(result.exceededTarget).toBe(false);
      expect(result.maxFirstSweepDelayMs).toBeLessThanOrEqual(PDF_FIRST_SWEEP_TARGET_MS);
    }
  });

  it("handles 21, 41, and 101 older due jobs ahead of target job within 1 hour", async () => {
    for (const backlogJobsAhead of [21, 41, 101]) {
      const result = await runFirstSweepDelay({
        clinicCount: 25,
        perVisitMs: 5,
        backlogJobsAhead,
      });
      expect(result.reached).toBe(true);
      expect(result.exceededTarget).toBe(false);
      expect(result.maxFirstSweepDelayMs).toBeLessThanOrEqual(PDF_FIRST_SWEEP_TARGET_MS);
    }
  });

  it("handles mixed failing, busy, suspended clinics and store failures within 1 hour", async () => {
    const mixed = await runFirstSweepDelay({
      clinicCount: 25,
      perVisitMs: 10,
      failingClinicIndices: [1, 5],
      busyClinicIndices: [2, 8],
      suspendedClinicIndices: [3, 9],
      storeFailure: true,
    });
    expect(mixed.reached).toBe(true);
    expect(mixed.backoffs).toBeGreaterThan(0);
    expect(mixed.perCategoryPages["jobs"]).toBeGreaterThan(0);
    expect(mixed.exceededTarget).toBe(false);
  });

  it("handles single clinic at 10s per visit within 1 hour", async () => {
    const result = await runFirstSweepDelay({ clinicCount: 1, perVisitMs: 10_000 });
    expect(result.reached).toBe(true);
    expect(result.exceededTarget).toBe(false);
  });

  it("handles 1,000 clinics at normal latency within 1 hour", async () => {
    const result = await runFirstSweepDelay({ clinicCount: 1_000, perVisitMs: 5 });
    expect(result.reached).toBe(true);
    expect(result.exceededTarget).toBe(false);
    expect(result.maxFirstSweepDelayMs).toBeLessThanOrEqual(PDF_FIRST_SWEEP_TARGET_MS);
  });

  it("visibly exceeds PDF_FIRST_SWEEP_TARGET_MS under severe overload (40 clinics x 10s across 10 lanes)", async () => {
    const result = await runFirstSweepDelay({ clinicCount: 40, perVisitMs: 10_000 });
    expect(result.reached).toBe(true);
    expect(result.exceededTarget).toBe(true);
    expect(result.maxFirstSweepDelayMs).toBeGreaterThan(PDF_FIRST_SWEEP_TARGET_MS);
  });
});

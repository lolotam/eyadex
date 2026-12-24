import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PDF_LOG_COUNT_MAX } from "../pdf-schedule-policy.ts";
import type { PdfEvidenceProbeStore } from "../ports/pdf-evidence-probes.ts";
import { PdfProbePass } from "../probe-pdf-evidence.ts";
import { createPdfEvidenceScheduler } from "../schedule-pdf-evidence.ts";
import {
  createClock,
  createFakeFinder,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";

const ZERO_TOTALS = {
  clinicsVisited: 0,
  clinicsFailed: 0,
  unproven: 0,
  oldestUnprovenAgeSeconds: 0,
  readyJobWithoutArtifact: 0,
  inconsistentUploads: 0,
  capped: false,
};

const EMPTY_SWEEP = {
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
};

const EMPTY_SCAN = {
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

describe("probe-pdf-evidence", () => {
  it("runs overview then probe sequentially and checks abort before, between, and after", async () => {
    const clinicId = randomUUID();
    const order: string[] = [];
    const controller = new AbortController();
    const store: PdfEvidenceProbeStore = {
      overview: vi.fn(async () => {
        order.push("overview");
        controller.abort(new Error("mid_abort"));
        return { unproven: 0, oldestUnprovenAt: null };
      }),
      probe: vi.fn(async () => {
        order.push("probe");
        return { readyJobWithoutArtifact: 0, inconsistentUploads: 0 };
      }),
    };

    const pass = new PdfProbePass(store, () => 10_000);
    await expect(pass.visit(clinicId, controller.signal)).rejects.toThrow("mid_abort");
    expect(order).toEqual(["overview"]);
    // Abort must NOT increment clinicsFailed
    expect(pass.finish().clinicsFailed).toBe(0);
    expect(store.probe).not.toHaveBeenCalled();

    const preAborted = AbortSignal.abort(new Error("pre_abort"));
    await expect(pass.visit(clinicId, preAborted)).rejects.toThrow("pre_abort");
    expect(store.overview).toHaveBeenCalledTimes(1);
    expect(pass.finish().clinicsFailed).toBe(0);

    const afterOrder: string[] = [];
    const afterController = new AbortController();
    const afterReason = new Error("post_abort");
    const afterPass = new PdfProbePass(
      {
        overview: vi.fn(async () => {
          afterOrder.push("overview");
          return { unproven: 4, oldestUnprovenAt: new Date(1_000) };
        }),
        probe: vi.fn(async () => {
          afterOrder.push("probe");
          afterController.abort(afterReason);
          return { readyJobWithoutArtifact: 2, inconsistentUploads: 3 };
        }),
      },
      () => 10_000,
    );
    await expect(afterPass.visit(clinicId, afterController.signal)).rejects.toBe(afterReason);
    expect(afterOrder).toEqual(["overview", "probe"]);
    expect(afterPass.finish()).toEqual(ZERO_TOTALS);
  });

  it("saturates counts and age at PDF_LOG_COUNT_MAX and sets capped only when strictly exceeded", async () => {
    const store: PdfEvidenceProbeStore = {
      overview: vi.fn(async () => ({
        unproven: PDF_LOG_COUNT_MAX,
        oldestUnprovenAt: new Date(0),
      })),
      probe: vi.fn(async () => ({
        readyJobWithoutArtifact: 0,
        inconsistentUploads: 0,
      })),
    };
    const pass = new PdfProbePass(store, () => 5_000);
    await pass.visit(randomUUID(), new AbortController().signal);
    const exact = pass.finish();
    expect(exact.unproven).toBe(PDF_LOG_COUNT_MAX);
    expect(exact.oldestUnprovenAgeSeconds).toBe(5);
    expect(exact.capped).toBe(false);

    // One more tips unproven over PDF_LOG_COUNT_MAX
    const overflowPass = new PdfProbePass(
      {
        overview: vi
          .fn()
          .mockResolvedValueOnce({
            unproven: PDF_LOG_COUNT_MAX,
            oldestUnprovenAt: new Date(10_000),
          })
          .mockResolvedValueOnce({ unproven: 1, oldestUnprovenAt: new Date(1_000) }),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      () => 15_000,
    );
    await overflowPass.visit(randomUUID(), new AbortController().signal);
    await overflowPass.visit(randomUUID(), new AbortController().signal);
    const overflow = overflowPass.finish();
    expect(overflow.unproven).toBe(PDF_LOG_COUNT_MAX);
    expect(overflow.oldestUnprovenAgeSeconds).toBe(14);
    expect(overflow.capped).toBe(true);

    // oldestUnprovenAgeSeconds exceeding PDF_LOG_COUNT_MAX clamps and sets capped: true
    const ageOverflowPass = new PdfProbePass(
      {
        overview: vi.fn(async () => ({ unproven: 1, oldestUnprovenAt: new Date(0) })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      () => (PDF_LOG_COUNT_MAX + 500) * 1_000,
    );
    await ageOverflowPass.visit(randomUUID(), new AbortController().signal);
    const ageOverflow = ageOverflowPass.finish();
    expect(ageOverflow.oldestUnprovenAgeSeconds).toBe(PDF_LOG_COUNT_MAX);
    expect(ageOverflow.capped).toBe(true);
  });

  it("clamps future clock skew to 0 and resets all state after finish()", async () => {
    const pass = new PdfProbePass(
      {
        overview: vi.fn(async () => ({ unproven: 1, oldestUnprovenAt: new Date(50_000) })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 2, inconsistentUploads: 3 })),
      },
      () => 10_000,
    );
    await pass.visit(randomUUID(), new AbortController().signal);
    const first = pass.finish();
    expect(first).toEqual({
      clinicsVisited: 1,
      clinicsFailed: 0,
      unproven: 1,
      oldestUnprovenAgeSeconds: 0,
      readyJobWithoutArtifact: 2,
      inconsistentUploads: 3,
      capped: false,
    });
    expect(pass.finish()).toEqual({
      clinicsVisited: 0,
      clinicsFailed: 0,
      unproven: 0,
      oldestUnprovenAgeSeconds: 0,
      readyJobWithoutArtifact: 0,
      inconsistentUploads: 0,
      capped: false,
    });
  });

  it("validates before accumulating so invalid payloads throw RangeError with zero partial mutation", async () => {
    const invalidCases: Array<PdfEvidenceProbeStore> = [
      {
        overview: vi.fn(async () => ({ unproven: -1, oldestUnprovenAt: null })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      {
        overview: vi.fn(async () => ({ unproven: 0, oldestUnprovenAt: new Date(1_000) })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      {
        overview: vi.fn(async () => ({ unproven: 1, oldestUnprovenAt: null })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      {
        overview: vi.fn(async () => ({ unproven: 1, oldestUnprovenAt: new Date(Number.NaN) })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      {
        overview: vi.fn(async () => ({ unproven: 3, oldestUnprovenAt: new Date(1_000) })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 1.5, inconsistentUploads: 0 })),
      },
      {
        overview: vi.fn(async () => ({ unproven: 3, oldestUnprovenAt: new Date(1_000) })),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 4, inconsistentUploads: -2 })),
      },
    ];

    for (const store of invalidCases) {
      const pass = new PdfProbePass(store, () => 10_000);
      await expect(pass.visit(randomUUID(), new AbortController().signal)).rejects.toBeInstanceOf(
        RangeError,
      );
      expect(pass.finish()).toEqual({ ...ZERO_TOTALS, clinicsFailed: 1 });
    }

    const failingPass = new PdfProbePass(
      {
        overview: vi.fn(async () => ({ unproven: 3, oldestUnprovenAt: new Date(1_000) })),
        probe: vi.fn(async () => {
          throw new Error("probe_db_down");
        }),
      },
      () => 10_000,
    );
    await expect(failingPass.visit(randomUUID(), new AbortController().signal)).rejects.toThrow(
      "probe_db_down",
    );
    expect(failingPass.finish()).toEqual({ ...ZERO_TOTALS, clinicsFailed: 1 });
  });

  it("emits probe completed and evidence alert on dirty wrap, and no alert when clean", async () => {
    const clinics = makeClinicIds(1);
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    let dirty = false;

    const scheduler = createPdfEvidenceScheduler({
      finder: createFakeFinder(clinics),
      sweep: { sweepPage: vi.fn(async () => EMPTY_SWEEP) },
      scan: { scanPage: vi.fn(async () => EMPTY_SCAN) },
      probes: {
        overview: vi.fn(async () =>
          dirty
            ? { unproven: 2, oldestUnprovenAt: new Date(1_000) }
            : { unproven: 0, oldestUnprovenAt: null },
        ),
        probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
      },
      logger: capture.logger,
      monotonicNow: clock.now,
      wallNow: () => 11_000,
      timers: timers.timers,
    });

    scheduler.start();
    // Clean cycle
    for (let i = 0; i < 20; i += 1) {
      timers.fireNext();
      await flushMicrotasks();
    }
    expect(capture.lines().filter((l) => l["msg"] === "invoice pdf probe completed")).toHaveLength(
      1,
    );
    expect(capture.lines().filter((l) => l["msg"] === "invoice pdf evidence alert")).toHaveLength(
      0,
    );

    // Advance to next probe cycle with dirty data
    dirty = true;
    clock.advance(900_000);
    for (let i = 0; i < 40; i += 1) {
      timers.fireNext();
      await flushMicrotasks();
      if (capture.lines().some((l) => l["msg"] === "invoice pdf evidence alert")) break;
    }
    const alert = capture.lines().find((l) => l["msg"] === "invoice pdf evidence alert");
    expect(alert?.["invoicePdf"]).toMatchObject({
      category: "probe",
      unproven: 2,
      oldestUnprovenAgeSeconds: 10,
    });
    await scheduler.stop();
  });
});

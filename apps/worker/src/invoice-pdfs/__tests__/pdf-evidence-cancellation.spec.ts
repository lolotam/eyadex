import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { PDF_EVIDENCE_VISIT_MS } from "../pdf-schedule-policy.ts";
import type { PdfBlobStore } from "../ports/pdf-blob-store.ts";
import type { PdfCleanupStore } from "../ports/pdf-cleanup-store.ts";
import type { PdfEvidenceProbeStore } from "../ports/pdf-evidence-probes.ts";
import { createPdfEvidenceScheduler } from "../schedule-pdf-evidence.ts";
import { visitPdfJob } from "../visit-pdf-job.ts";
import {
  createClock,
  createDeferred,
  createFakeFinder,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";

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

function makeEmptyProbes(): PdfEvidenceProbeStore {
  return {
    overview: vi.fn(async () => ({ unproven: 0, oldestUnprovenAt: null })),
    probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
  };
}

describe("pdf-evidence-cancellation", () => {
  it("visitPdfJob checks abort strictly before settleJob and never calls settleJob when aborted", async () => {
    const clinicId = randomUUID();
    const jobId = randomUUID();
    const uploadId = randomUUID();
    const controller = new AbortController();
    const abortReason = new PdfCauseError("pdf_lease_aborted");

    const cleanup: PdfCleanupStore = {
      dueJobs: vi.fn(async () => []),
      jobUploads: vi.fn(async () => [uploadId]),
      advanceUpload: vi.fn(async () => ({ kind: "unproven" as const })),
      finishDeletion: vi.fn(async () => "applied" as const),
      rescheduleDeletion: vi.fn(async () => "applied" as const),
      settleJob: vi.fn(async () => ({
        kind: "settled" as const,
        marker: "cleared" as const,
        uploads: 1,
        deleted: 0,
      })),
    };
    const blobs: PdfBlobStore = {
      put: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      exists: vi.fn(async () => false),
    };
    let recheckedValue = 0;
    const counts = {
      jobsVisited: 0,
      anomalies: 0,
      deleted: 0,
      stillPresent: 0,
      storeFailed: 0,
      get rechecked() {
        return recheckedValue;
      },
      set rechecked(next: number) {
        recheckedValue = next;
        // Abort strictly after visitPdfUpload's final abort check and before visitPdfJob calls settleJob
        controller.abort(abortReason);
      },
      markersCleared: 0,
      markersMoved: 0,
    };

    await expect(
      visitPdfJob(
        { cleanup, blobs },
        clinicId,
        jobId,
        { recheckMs: 60_000, reconcileMs: 60_000 },
        counts,
        controller.signal,
      ),
    ).rejects.toBe(abortReason);

    expect(cleanup.advanceUpload).toHaveBeenCalledTimes(1);
    expect(recheckedValue).toBe(1);
    expect(cleanup.settleJob).not.toHaveBeenCalled();
  });

  it("aborts sweep visit after PDF_EVIDENCE_VISIT_MS, awaits settlement, and logs timedOut: true", async () => {
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    const settled = createDeferred<void>();
    let observedReason: unknown;
    let visitSignal: AbortSignal | undefined;
    let secondCallStarted = false;

    const scheduler = createPdfEvidenceScheduler({
      finder: createFakeFinder(makeClinicIds(1)),
      sweep: {
        sweepPage: vi.fn(async (_c, cat, signal) => {
          if (cat === "expiry") {
            visitSignal = signal;
            signal.addEventListener("abort", () => {
              observedReason = signal.reason;
            });
            await settled.promise;
            return { ...EMPTY_SWEEP, listed: 1, report: { ...EMPTY_SWEEP.report, expired: 1 } };
          }
          secondCallStarted = true;
          throw new Error("should_not_run_until_settled");
        }),
      },
      scan: { scanPage: vi.fn(async () => EMPTY_SCAN) },
      probes: makeEmptyProbes(),
      logger: capture.logger,
      monotonicNow: clock.now,
      wallNow: () => 0,
      timers: timers.timers,
    });

    scheduler.start();
    timers.fireNext();
    await flushMicrotasks();
    expect(timers.pending().some((t) => t.delayMs === PDF_EVIDENCE_VISIT_MS)).toBe(true);
    timers.fireNext();
    await flushMicrotasks();

    expect(visitSignal?.aborted).toBe(true);
    expect(observedReason).toBeInstanceOf(PdfCauseError);
    expect((observedReason as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
    expect(secondCallStarted).toBe(false);

    settled.resolve();
    await flushMicrotasks();
    const completed = capture.lines().find((l) => l["msg"] === "invoice pdf sweep completed");
    expect(completed?.["invoicePdf"]).toMatchObject({ category: "expiry", timedOut: true });
    await scheduler.stop();
  });

  it("awaits timeout rejection before next lane, advances cursor, and logs lease_expired failure", async () => {
    const clinics = makeClinicIds(2);
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    const settled = createDeferred<void>();
    let visitSignal: AbortSignal | undefined;
    let nextLaneStarted = false;
    const expiryClinics: string[] = [];

    const scheduler = createPdfEvidenceScheduler({
      finder: createFakeFinder(clinics),
      sweep: {
        sweepPage: vi.fn(async (clinicId, cat, signal) => {
          if (cat === "expiry") {
            expiryClinics.push(clinicId);
            if (clinicId === clinics[0]) {
              visitSignal = signal;
              await settled.promise;
              throw signal.reason;
            }
            return EMPTY_SWEEP;
          }
          nextLaneStarted = true;
          return EMPTY_SWEEP;
        }),
      },
      scan: { scanPage: vi.fn(async () => EMPTY_SCAN) },
      probes: makeEmptyProbes(),
      logger: capture.logger,
      monotonicNow: clock.now,
      wallNow: () => 0,
      timers: timers.timers,
    });

    scheduler.start();
    timers.fireNext();
    await flushMicrotasks();
    timers.fireNext();
    await flushMicrotasks();
    expect(visitSignal?.aborted).toBe(true);
    expect(nextLaneStarted).toBe(false);

    settled.reject(visitSignal?.reason);
    await flushMicrotasks();
    const failed = capture.lines().find((l) => l["msg"] === "invoice pdf sweep failed");
    expect(failed?.["invoicePdf"]).toMatchObject({
      category: "expiry",
      timedOut: true,
      code: "lease_expired",
    });

    // Advance until expiry visits the second clinic (cursor advanced past clinics[0])
    for (let i = 0; i < 30 && expiryClinics.length < 2; i += 1) {
      if (!timers.fireNext()) break;
      await flushMicrotasks();
    }
    expect(expiryClinics).toEqual(clinics);
    await scheduler.stop();
  });

  it("cleans up timeout timer on fast completion and logs no failure on normal stop()", async () => {
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    const pendingStop = createDeferred<void>();
    const probes: PdfEvidenceProbeStore = {
      overview: vi.fn(async () => {
        await pendingStop.promise;
        return { unproven: 0, oldestUnprovenAt: null };
      }),
      probe: vi.fn(async () => ({ readyJobWithoutArtifact: 0, inconsistentUploads: 0 })),
    };

    const scheduler = createPdfEvidenceScheduler({
      finder: createFakeFinder(makeClinicIds(1)),
      sweep: { sweepPage: vi.fn(async () => EMPTY_SWEEP) },
      scan: { scanPage: vi.fn(async () => EMPTY_SCAN) },
      probes,
      logger: capture.logger,
      monotonicNow: clock.now,
      wallNow: () => 0,
      timers: timers.timers,
    });

    scheduler.start();
    for (let i = 0; i < 9; i += 1) {
      expect(timers.fireNext()).toBe(true);
      await flushMicrotasks();
    }
    expect(timers.cancelCount).toBe(9);
    expect(probes.overview).not.toHaveBeenCalled();

    expect(timers.fireNext()).toBe(true);
    await flushMicrotasks();
    expect(probes.overview).toHaveBeenCalledTimes(1);
    expect(timers.pending().some((t) => t.delayMs === PDF_EVIDENCE_VISIT_MS)).toBe(false);
    expect(timers.recorded.filter((t) => t.delayMs === PDF_EVIDENCE_VISIT_MS)).toHaveLength(9);

    const stopPromise = scheduler.stop();
    pendingStop.reject(new PdfCauseError("pdf_lease_aborted"));
    await stopPromise;
    expect(capture.lines().filter((l) => String(l["msg"]).endsWith(" failed"))).toHaveLength(0);
  });
});

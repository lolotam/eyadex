import { describe, expect, it, vi } from "vitest";

import {
  PDF_LOOP_YIELD_MS,
  PDF_PURGE_INTERVAL_MS,
  PDF_RETRY_DELAYS_MS,
} from "../pdf-schedule-policy.ts";
import { createPdfEvidencePurger } from "../purge-pdf-evidence.ts";
import {
  createClock,
  createDeferred,
  createFakeFinder,
  createFakeTimers,
  createLogCapture,
  flushMicrotasks,
  makeClinicIds,
} from "./pdf-schedule-fixtures.ts";

describe("purge-pdf-evidence", () => {
  it("runs one clinic per tick, advances on success and deadlock failure without retry, and logs aggregate only", async () => {
    const clinics = makeClinicIds(3);
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    const called: string[] = [];

    const outbox = {
      purgeInvoicePdfEvidence: vi.fn(async (clinicId: string) => {
        called.push(clinicId);
        if (clinicId === clinics[1]) {
          const err = new Error("deadlock detected") as Error & { code: string };
          err.code = "40P01";
          throw err;
        }
      }),
      purgeExpired: vi.fn(async () => 0),
      close: vi.fn(async () => undefined),
    };

    const purger = createPdfEvidencePurger({
      finder: createFakeFinder(clinics),
      outbox,
      logger: capture.logger,
      monotonicNow: clock.now,
      timers: timers.timers,
    });

    purger.start();
    // 3 clinics + 1 wrap turn = 4 turns
    for (let i = 0; i < 4; i += 1) {
      timers.fireNext();
      await flushMicrotasks();
    }

    expect(called).toEqual(clinics);
    const completed = capture.lines().find((l) => l["msg"] === "invoice pdf purge completed");
    expect(completed?.["invoicePdf"]).toMatchObject({
      callsSucceeded: 2,
      callsFailed: 1,
      durationMs: 3 * PDF_LOOP_YIELD_MS,
    });
    expect(capture.lines().filter((l) => l["msg"] === "invoice pdf purge failed")).toHaveLength(1);
    expect(timers.pending()[0]?.delayMs).toBe(PDF_PURGE_INTERVAL_MS - 3 * PDF_LOOP_YIELD_MS);
    expect(outbox.purgeExpired).not.toHaveBeenCalled();
    expect(outbox.close).not.toHaveBeenCalled();

    await purger.stop();
  });

  it("backs off on finder.page failures preserving cursor, escalates through pdfBackoffMs, and resets after recovery", async () => {
    const clinics = makeClinicIds(1);
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    let finderCalls = 0;

    const finder = createFakeFinder(async () => {
      finderCalls += 1;
      if (finderCalls <= 2 || finderCalls === 4) throw new Error("finder_down");
      return clinics;
    });
    const outbox = { purgeInvoicePdfEvidence: vi.fn(async () => undefined) };

    const purger = createPdfEvidencePurger({
      finder,
      outbox,
      logger: capture.logger,
      monotonicNow: clock.now,
      timers: timers.timers,
    });

    purger.start();
    timers.fireNext();
    await flushMicrotasks();
    expect(timers.pending()[0]?.delayMs).toBe(PDF_RETRY_DELAYS_MS[0]);

    timers.fireNext();
    await flushMicrotasks();
    expect(timers.pending()[0]?.delayMs).toBe(PDF_RETRY_DELAYS_MS[1]);

    // Third attempt succeeds and calls purge once
    timers.fireNext();
    await flushMicrotasks();
    expect(outbox.purgeInvoicePdfEvidence).toHaveBeenCalledWith(clinics[0]);

    // Tick 4 wraps #lastPage without calling finder.page (clinics.length < 25)
    timers.fireNext();
    await flushMicrotasks();

    // Tick 5 triggers finder failure #4 -> backoff MUST reset to PDF_RETRY_DELAYS_MS[0], not [2]
    timers.fireNext();
    await flushMicrotasks();
    expect(timers.pending()[0]?.delayMs).toBe(PDF_RETRY_DELAYS_MS[0]);
    expect(capture.lines().filter((l) => l["msg"] === "invoice pdf purge failed")).toHaveLength(3);

    await purger.stop();
  });

  it("waits hourly even when all clinics fail, and continues immediately if cycle already exceeded interval", async () => {
    const clinics = makeClinicIds(1);
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    let cycle = 0;

    const outbox = {
      purgeInvoicePdfEvidence: vi.fn(async () => {
        cycle += 1;
        if (cycle === 1) throw new Error("lost_commit_ack");
        clock.advance(PDF_PURGE_INTERVAL_MS + 100);
      }),
    };

    const purger = createPdfEvidencePurger({
      finder: createFakeFinder(clinics),
      outbox,
      logger: capture.logger,
      monotonicNow: clock.now,
      timers: timers.timers,
    });

    purger.start();
    // Cycle 1: 1 failing clinic + wrap -> sleeps PDF_PURGE_INTERVAL_MS minus 1 yield
    timers.fireNext();
    await flushMicrotasks();
    timers.fireNext();
    await flushMicrotasks();
    expect(timers.pending()[0]?.delayMs).toBe(PDF_PURGE_INTERVAL_MS - PDF_LOOP_YIELD_MS);

    // Cycle 2: exceeds hourly interval -> yields via continue (10ms) instead of sleeping an hour
    timers.fireNext();
    await flushMicrotasks();
    timers.fireNext();
    await flushMicrotasks();
    expect(timers.pending()[0]?.delayMs).toBe(PDF_LOOP_YIELD_MS);

    await purger.stop();
  });

  it("awaits in-flight purgeInvoicePdfEvidence on stop() without logging failure", async () => {
    const clinics = makeClinicIds(1);
    const clock = createClock(0);
    const timers = createFakeTimers(clock);
    const capture = createLogCapture();
    const inFlight = createDeferred<void>();
    let finished = false;

    const outbox = {
      purgeInvoicePdfEvidence: vi.fn(async () => {
        await inFlight.promise;
        finished = true;
      }),
    };

    const purger = createPdfEvidencePurger({
      finder: createFakeFinder(clinics),
      outbox,
      logger: capture.logger,
      monotonicNow: clock.now,
      timers: timers.timers,
    });

    purger.start();
    timers.fireNext();
    await flushMicrotasks();

    const stopPromise = purger.stop();
    expect(finished).toBe(false);
    inFlight.resolve();
    await stopPromise;
    expect(finished).toBe(true);
    expect(capture.lines().filter((l) => l["msg"] === "invoice pdf purge failed")).toHaveLength(0);
  });
});

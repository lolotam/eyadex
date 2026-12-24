import { describe, expect, it } from "vitest";

import { PDF_SWEEP_PAGE } from "../domain/pdf-cleanup-delays.ts";
import { PdfClinicCursor } from "../pdf-clinic-cursor.ts";
import {
  PDF_EVIDENCE_INTERVAL_MS,
  PDF_EVIDENCE_VISIT_MS,
  PDF_FIRST_SWEEP_TARGET_MS,
  PDF_LOG_COUNT_MAX,
  PDF_LOOP_YIELD_MS,
  PDF_POLL_BUDGET_MS,
  PDF_POLL_BUSY_MS,
  PDF_POLL_IDLE_MS,
  PDF_POLL_MAX_VISITS,
  PDF_PROBE_INTERVAL_MS,
  PDF_PURGE_INTERVAL_MS,
  PDF_RETRY_DELAYS_MS,
  PDF_SCAN_CATEGORIES,
  PDF_SWEEP_CATEGORIES,
  pdfBackoffMs,
} from "../pdf-schedule-policy.ts";
import { PDF_CLINIC_PAGE_MAX } from "../ports/pdf-clinic-finder.ts";
import { createDeferred, createFakeFinder, makeClinicIds } from "./pdf-schedule-fixtures.ts";

describe("pdf-schedule-policy", () => {
  it("exports the frozen P4b-3d.2a scheduling constants and categories", () => {
    expect(PDF_POLL_BUDGET_MS).toBe(250);
    expect(PDF_POLL_MAX_VISITS).toBe(100);
    expect(PDF_POLL_IDLE_MS).toBe(2_000);
    expect(PDF_POLL_BUSY_MS).toBe(250);
    expect(PDF_LOOP_YIELD_MS).toBe(10);
    expect(PDF_EVIDENCE_INTERVAL_MS).toBe(60_000);
    expect(PDF_EVIDENCE_VISIT_MS).toBe(10_000);
    expect(PDF_PROBE_INTERVAL_MS).toBe(900_000);
    expect(PDF_PURGE_INTERVAL_MS).toBe(3_600_000);
    expect(PDF_RETRY_DELAYS_MS).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(PDF_LOG_COUNT_MAX).toBe(9_999_999);
    expect(PDF_FIRST_SWEEP_TARGET_MS).toBe(3_600_000);
    expect(PDF_SWEEP_CATEGORIES).toEqual(["expiry", "jobs"]);
    expect(PDF_SCAN_CATEGORIES).toEqual([
      "deletingDue",
      "stampedUnknowns",
      "orphanUploads",
      "retiredPublications",
      "expiredAllocations",
      "dueUnknowns",
      "markerlessJobs",
    ]);
    expect(PDF_CLINIC_PAGE_MAX).toBe(25);
    expect(PDF_SWEEP_PAGE).toBe(20);
  });

  it("computes bounded backoff for 1..6 and caps values above 6 at 30_000", () => {
    expect(pdfBackoffMs(1)).toBe(1_000);
    expect(pdfBackoffMs(2)).toBe(2_000);
    expect(pdfBackoffMs(3)).toBe(4_000);
    expect(pdfBackoffMs(4)).toBe(8_000);
    expect(pdfBackoffMs(5)).toBe(16_000);
    expect(pdfBackoffMs(6)).toBe(30_000);
    expect(pdfBackoffMs(7)).toBe(30_000);
    expect(pdfBackoffMs(100)).toBe(30_000);
  });

  it("rejects non-positive, fractional, and non-finite failure counts with RangeError", () => {
    for (const invalid of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => pdfBackoffMs(invalid)).toThrow(RangeError);
    }
  });
});

describe("PdfClinicCursor", () => {
  it("peeks the current clinic until advance() is called and starts at after = null", async () => {
    const clinics = makeClinicIds(2);
    const finder = createFakeFinder(clinics);
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[0] });
    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[0] });
    expect(finder.page).toHaveBeenCalledTimes(1);
    expect(finder.page).toHaveBeenCalledWith(null, PDF_CLINIC_PAGE_MAX);

    cursor.advance();
    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[1] });
    expect(finder.page).toHaveBeenCalledTimes(1);
  });

  it("throws Error('pdf_cursor_no_clinic') when advance() is called with no pending clinic", async () => {
    const clinics = makeClinicIds(2);
    const finder = createFakeFinder(clinics);
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    expect(() => cursor.advance()).toThrow("pdf_cursor_no_clinic");

    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[0] });
    cursor.advance();
    expect(() => cursor.advance()).toThrow("pdf_cursor_no_clinic");

    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[1] });
    cursor.advance();
    expect(await cursor.next(signal)).toEqual({ kind: "wrapped" });
    expect(() => cursor.advance()).toThrow("pdf_cursor_no_clinic");
  });

  it("throws Error('pdf_cursor_busy') on concurrent next() or advance() during an in-flight fetch", async () => {
    const pending = createDeferred<readonly string[]>();
    const finder = createFakeFinder(() => pending.promise);
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    const first = cursor.next(signal);
    await expect(cursor.next(signal)).rejects.toThrow("pdf_cursor_busy");
    expect(() => cursor.advance()).toThrow("pdf_cursor_busy");

    const ids = makeClinicIds(1);
    pending.resolve(ids);
    expect(await first).toEqual({ kind: "clinic", clinicId: ids[0] });
  });

  it("wraps once after a short page and resets after = null without an extra fetch", async () => {
    const clinics = makeClinicIds(3);
    const finder = createFakeFinder(clinics);
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    for (const id of clinics) {
      expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: id });
      cursor.advance();
    }
    expect(await cursor.next(signal)).toEqual({ kind: "wrapped" });
    expect(finder.page).toHaveBeenCalledTimes(1);

    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[0] });
    expect(finder.page).toHaveBeenCalledTimes(2);
    expect(finder.page).toHaveBeenLastCalledWith(null, PDF_CLINIC_PAGE_MAX);
  });

  it("fetches the next page after a full 25-row page and wraps when that page is empty", async () => {
    const clinics = makeClinicIds(25);
    const finder = createFakeFinder(clinics);
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    for (const id of clinics) {
      expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: id });
      cursor.advance();
    }
    expect(await cursor.next(signal)).toEqual({ kind: "wrapped" });
    expect(finder.page).toHaveBeenCalledTimes(2);
    expect(finder.page).toHaveBeenNthCalledWith(1, null, 25);
    expect(finder.page).toHaveBeenNthCalledWith(2, clinics[24], 25);

    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[0] });
    expect(finder.page).toHaveBeenNthCalledWith(3, null, 25);
  });

  it("wraps once on an empty initial page without an immediate re-fetch", async () => {
    const finder = createFakeFinder([]);
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    expect(await cursor.next(signal)).toEqual({ kind: "wrapped" });
    expect(finder.page).toHaveBeenCalledTimes(1);
    expect(await cursor.next(signal)).toEqual({ kind: "wrapped" });
    expect(finder.page).toHaveBeenCalledTimes(2);
  });

  it("preserves after when finder.page throws", async () => {
    const clinics = makeClinicIds(26);
    let failSecond = true;
    const finder = createFakeFinder(async (after, limit) => {
      if (after === clinics[24] && failSecond) {
        failSecond = false;
        throw new Error("transient_finder_error");
      }
      const start = after === null ? 0 : clinics.findIndex((id) => id > after);
      return start === -1 ? [] : clinics.slice(start, start + limit);
    });
    const cursor = new PdfClinicCursor(finder);
    const signal = new AbortController().signal;

    for (let i = 0; i < 25; i += 1) {
      expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[i] });
      cursor.advance();
    }
    await expect(cursor.next(signal)).rejects.toThrow("transient_finder_error");
    expect(await cursor.next(signal)).toEqual({ kind: "clinic", clinicId: clinics[25] });
    expect(finder.page).toHaveBeenLastCalledWith(clinics[24], 25);
  });

  it("checks signal.throwIfAborted() before fetch, after fetch, and before returning buffered clinic without consuming it", async () => {
    const clinics = makeClinicIds(2);
    const pending = createDeferred<readonly string[]>();
    const finder = createFakeFinder(() => pending.promise);
    const cursor = new PdfClinicCursor(finder);

    const abortedBefore = new AbortController();
    const beforeReason = new Error("abort_before_fetch");
    abortedBefore.abort(beforeReason);
    await expect(cursor.next(abortedBefore.signal)).rejects.toBe(beforeReason);
    expect(finder.page).not.toHaveBeenCalled();

    const during = new AbortController();
    const duringReason = new Error("abort_during_fetch");
    const fetchPromise = cursor.next(during.signal);
    during.abort(duringReason);
    pending.resolve(clinics);
    await expect(fetchPromise).rejects.toBe(duringReason);
    expect(() => cursor.advance()).toThrow("pdf_cursor_no_clinic");

    const abortedBuffered = new AbortController();
    const bufferedReason = new Error("abort_buffered");
    abortedBuffered.abort(bufferedReason);
    await expect(cursor.next(abortedBuffered.signal)).rejects.toBe(bufferedReason);

    const liveSignal = new AbortController().signal;
    expect(await cursor.next(liveSignal)).toEqual({ kind: "clinic", clinicId: clinics[0] });
    expect(finder.page).toHaveBeenCalledTimes(1);
  });

  it("checks signal.throwIfAborted() before consuming a short-page wrap boundary", async () => {
    const clinics = makeClinicIds(2);
    const finder = createFakeFinder(clinics);
    const cursor = new PdfClinicCursor(finder);
    const liveSignal = new AbortController().signal;

    for (const id of clinics) {
      expect(await cursor.next(liveSignal)).toEqual({ kind: "clinic", clinicId: id });
      cursor.advance();
    }

    const abortedAtWrap = new AbortController();
    const wrapReason = new Error("abort_at_wrap");
    abortedAtWrap.abort(wrapReason);
    await expect(cursor.next(abortedAtWrap.signal)).rejects.toBe(wrapReason);
    expect(finder.page).toHaveBeenCalledTimes(1);

    expect(await cursor.next(liveSignal)).toEqual({ kind: "wrapped" });
    expect(finder.page).toHaveBeenCalledTimes(1);
  });
});

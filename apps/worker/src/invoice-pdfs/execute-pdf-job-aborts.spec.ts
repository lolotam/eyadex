import { afterEach, describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import { createExecutionHarness, makeJob } from "./__tests__/execute-pdf-job-fakes.ts";

describe("createPdfJobExecution budgets and aborts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops immediately when stopping signal is already aborted (a)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const stopping = new AbortController();
    stopping.abort();
    const result = await createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal);
    expect(result).toEqual({
      outcome: "failed",
      code: "lease_expired",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).not.toContain("eligibility");
    expect(h.calls).not.toContain("render");
    expect(h.calls).toContain("recordFailure:lease_expired");
  });

  it("awaits the running render to completion when stopping aborts mid-render (b)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const stopping = new AbortController();
    let renderFinished = false;
    h.setRender(async () => {
      stopping.abort();
      await new Promise((resolve) => setTimeout(resolve, 25));
      renderFinished = true;
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });

    const result = await createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal);
    expect(renderFinished).toBe(true);
    expect(result).toEqual({
      outcome: "failed",
      code: "lease_expired",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).not.toContain("allocateUpload");
    expect(h.calls).not.toContain("put");
    expect(h.failures).toEqual(["lease_expired"]);
  });

  it("marks unknown and leaves uploadLeftUnresolved true when aborted mid-PUT (c)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const stopping = new AbortController();
    let sawReason: unknown;
    h.setPut(async (_k, _f, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            sawReason = signal.reason;
            reject(signal.reason);
          },
          { once: true },
        );
        stopping.abort();
      });
    });

    const result = await createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal);
    expect(sawReason).toBeInstanceOf(PdfCauseError);
    expect((sawReason as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
    expect(result).toEqual({
      outcome: "failed",
      code: "lease_expired",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: true,
    });
    expect(h.calls).toContain("markUnknown");
  });

  it("skips PUT and marks unsent when pre-PUT heartbeat answers lost_lease (d)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setHeartbeat(async () => ({ kind: "lost_lease" }));
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "lease_lost",
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).not.toContain("put");
    expect(h.calls).toContain("markUnsent");
  });

  it("skips PUT and records db_unavailable when pre-PUT heartbeat throws (d)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setHeartbeat(async () => {
      throw new Error("db down");
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "failed",
      code: "db_unavailable",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).not.toContain("put");
    expect(h.calls).toContain("markUnsent");
    expect(h.calls).not.toContain("markUnknown");
  });

  it("caps PUT signal by min(budget.workMs(now), uploadRemainingMs) using fake timers (e)", async () => {
    vi.useFakeTimers();
    const job = makeJob({ deadlineRemainingMs: 60_000 });
    const h = createExecutionHarness(job);
    h.setAllocation({
      kind: "applied",
      uploadId: h.uploadId,
      state: "allocated",
      storageKey: `clinic/${job.clinicId}/invoice-pdfs/${job.jobId}/${h.uploadId}`,
      uploadDeadlineAt: new Date(Date.now() + 200),
      uploadRemainingMs: 200,
    });
    let sawReason: unknown;
    h.setPut(async (_k, _f, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            sawReason = signal.reason;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    });

    const pending = createPdfJobExecution(h.deps)(job, h.renderer, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(250);
    const result = await pending;
    expect(sawReason).toBeInstanceOf(PdfCauseError);
    expect((sawReason as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
    expect(result.outcome).toBe("failed");
    expect(result.uploadLeftUnresolved).toBe(true);
  });

  it("skips allocation and PUT and records lease_expired when budget runs out between render and PUT (f, M)", async () => {
    const job = makeJob({ deadlineRemainingMs: 60_000 });
    const h = createExecutionHarness(job);
    h.setRender(async () => {
      h.setNow(60_000);
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });

    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "failed",
      code: "lease_expired",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).not.toContain("allocateUpload");
    expect(h.calls).not.toContain("markUnsent");
    expect(h.calls).not.toContain("markUnknown");
    expect(h.calls).not.toContain("put");
  });
});

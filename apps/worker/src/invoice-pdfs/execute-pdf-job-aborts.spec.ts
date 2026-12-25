import { afterEach, describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import { createExecutionHarness, makeJob } from "./__tests__/execute-pdf-job-fakes.ts";

describe("createPdfJobExecution budgets and aborts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
    let renderStarted!: () => void;
    const onRenderStarted = new Promise<void>((resolve) => {
      renderStarted = resolve;
    });
    let releaseRender!: () => void;
    const renderGate = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    let renderFinished = false;
    let executionFinished = false;
    h.setRender(async () => {
      stopping.abort();
      renderStarted();
      await renderGate;
      renderFinished = true;
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });

    const pending = createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal).then((res) => {
      executionFinished = true;
      return res;
    });
    await onRenderStarted;
    await new Promise((resolve) => setImmediate(resolve));
    expect(executionFinished).toBe(false);
    expect(h.failures).toEqual([]);

    releaseRender();
    const result = await pending;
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

  it("caps PUT signal by the smaller of budget.workMs(now) and uploadRemainingMs (e)", async () => {
    // Side 1: upload window (200 ms) is smaller than workMs (54_500 ms).
    const cap1 = new AbortController();
    const spy1 = vi.spyOn(AbortSignal, "timeout").mockReturnValue(cap1.signal);
    const job1 = makeJob({ deadlineRemainingMs: 60_000 });
    const h1 = createExecutionHarness(job1);
    h1.setAllocation({
      kind: "applied",
      uploadId: h1.uploadId,
      state: "allocated",
      storageKey: `clinic/${job1.clinicId}/invoice-pdfs/${job1.jobId}/${h1.uploadId}`,
      uploadDeadlineAt: new Date(Date.now() + 200),
      uploadRemainingMs: 200,
    });
    let sawReason1: unknown;
    h1.setPut(async (_k, _f, signal) => {
      const onAbort = () => {
        sawReason1 = signal.reason;
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cap1.abort();
      signal.removeEventListener("abort", onAbort);
      throw signal.reason;
    });

    const result1 = await createPdfJobExecution(h1.deps)(
      job1,
      h1.renderer,
      new AbortController().signal,
    );
    expect(spy1).toHaveBeenCalledWith(200);
    expect(sawReason1).toBeInstanceOf(PdfCauseError);
    expect((sawReason1 as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
    expect(result1).toMatchObject({ outcome: "failed", uploadLeftUnresolved: true });

    // Side 2: workMs (entry=1_000, cutoff=60_500, now=50_500 -> workMs=5_000) is smaller than window (20_000).
    const cap2 = new AbortController();
    spy1.mockReturnValue(cap2.signal);
    spy1.mockClear();
    const job2 = makeJob({ deadlineRemainingMs: 60_000 });
    const h2 = createExecutionHarness(job2);
    h2.setRender(async () => {
      h2.setNow(50_500);
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });
    h2.setAllocation({
      kind: "applied",
      uploadId: h2.uploadId,
      state: "allocated",
      storageKey: `clinic/${job2.clinicId}/invoice-pdfs/${job2.jobId}/${h2.uploadId}`,
      uploadDeadlineAt: new Date(Date.now() + 20_000),
      uploadRemainingMs: 20_000,
    });
    let sawReason2: unknown;
    h2.setPut(async (_k, _f, signal) => {
      const onAbort = () => {
        sawReason2 = signal.reason;
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cap2.abort();
      signal.removeEventListener("abort", onAbort);
      throw signal.reason;
    });

    const result2 = await createPdfJobExecution(h2.deps)(
      job2,
      h2.renderer,
      new AbortController().signal,
    );
    expect(spy1).toHaveBeenCalledWith(5_000);
    expect(sawReason2).toBeInstanceOf(PdfCauseError);
    expect((sawReason2 as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
    expect(result2).toMatchObject({ outcome: "failed", uploadLeftUnresolved: true });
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

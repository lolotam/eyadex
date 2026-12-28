import { afterEach, describe, expect, it, vi } from "vitest";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import { createExecutionHarness, makeJob } from "./__tests__/execute-pdf-job-fakes.ts";

describe("createPdfJobExecution upload window cap (C, E1)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("subtracts time elapsed since allocation from the upload window cap (C1)", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const job = makeJob({ deadlineRemainingMs: 60_000 });
    const h = createExecutionHarness(job);
    h.setRender(async () => {
      // entry=1_000, cutoff=60_500 -> after render now=31_500 (workMs=24_000).
      h.setNow(31_500);
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });
    h.setAllocation({
      kind: "applied",
      uploadId: h.uploadId,
      state: "allocated",
      storageKey: `clinic/${job.clinicId}/invoice-pdfs/${job.jobId}/${h.uploadId}`,
      uploadDeadlineAt: new Date(Date.now() + 20_000),
      uploadRemainingMs: 20_000,
    });
    h.setHeartbeat(async () => {
      // 6 s elapse between allocation and PUT -> workMs=18_000, windowLeft=14_000.
      h.setNow(37_500);
      return { kind: "applied" };
    });
    h.setPut(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });

    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(timeoutSpy).toHaveBeenCalledWith(14_000);
    expect(result).toMatchObject({
      outcome: "failed",
      code: "store_unavailable",
      uploadLeftUnresolved: true,
    });
  });

  it("uses the remaining upload window when it is smaller than workMs (C2)", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const job = makeJob({ deadlineRemainingMs: 60_000 });
    const h = createExecutionHarness(job);
    h.setAllocation({
      kind: "applied",
      uploadId: h.uploadId,
      state: "allocated",
      storageKey: `clinic/${job.clinicId}/invoice-pdfs/${job.jobId}/${h.uploadId}`,
      uploadDeadlineAt: new Date(Date.now() + 3_000),
      uploadRemainingMs: 3_000,
    });
    h.setHeartbeat(async () => {
      // 1 s elapses before PUT -> windowLeft=2_000 while workMs is still >50_000.
      h.setNow(2_000);
      return { kind: "applied" };
    });
    h.setPut(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });

    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(timeoutSpy).toHaveBeenCalledWith(2_000);
    expect(result).toMatchObject({
      outcome: "failed",
      code: "store_unavailable",
      uploadLeftUnresolved: true,
    });
  });

  it("maps an upload aborted by its own cap to lease_expired even when put rejects with a raw DOMException (E1)", async () => {
    const capController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(capController.signal);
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
    h.setPut(async () => {
      capController.abort();
      throw new DOMException("aborted", "AbortError");
    });

    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(timeoutSpy).toHaveBeenCalledWith(200);
    expect(result).toEqual({
      outcome: "failed",
      code: "lease_expired",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: true,
    });
  });
});

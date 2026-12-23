import { describe, expect, it, vi } from "vitest";

import type { InvoicePdfModel } from "@eyadex/invoice-pdf";
import { PdfCauseError } from "../domain/pdf-artifact.ts";
import type { LeasedPdfJob, PdfJobStore } from "../ports/pdf-job-store.ts";
import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";
import { runNextPdfJob } from "./run-next-pdf-job.ts";

const model = { patientName: "synthetic-document" } as InvoicePdfModel;
const job = (clinicId: string, attempt: number): LeasedPdfJob => ({
  clinicId,
  attempt,
  invoiceId: `invoice-${clinicId}`,
  jobId: `job-${clinicId}`,
  invoiceVersion: 1,
  renderRevision: "test",
  leaseToken: "synthetic",
  fence: BigInt(attempt),
  deadlineAt: new Date(60_000),
  leaseUntil: new Date(60_000),
  deadlineRemainingMs: 60_000,
});
const execute = async (_job: LeasedPdfJob, renderer: PdfModelRenderer) => {
  await renderer.render(model);
};

describe("worker PDF admission before claim", () => {
  it.each(["pdf_size_limit", "pdf_render_failed"] as const)(
    "keeps %s and leaves the other clinic's final attempt untouched",
    async (cause) => {
      let finish!: () => void;
      const cleanup = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let started!: () => void;
      const rendering = new Promise<void>((resolve) => {
        started = resolve;
      });
      const failure = new PdfCauseError(cause);
      let retired = false;
      const renderer = {
        get retired() {
          return retired;
        },
        render: vi.fn(async () => {
          started();
          await cleanup;
          retired = true;
          throw failure;
        }),
      };
      let otherAttempts = 2;
      const claimNext = vi.fn<PdfJobStore["claimNext"]>(async (clinicId) => ({
        kind: "claimed" as const,
        job: job(clinicId, clinicId === "other" ? ++otherAttempts : 1),
      }));
      const run = (clinic: string) => runNextPdfJob(renderer, { claimNext }, clinic, execute);
      const first = run("first");
      await rendering;
      await expect(run("other")).resolves.toBe("busy");
      finish();
      await expect(first).rejects.toBe(failure);
      await expect(run("other")).resolves.toBe("retired");
      expect(claimNext).toHaveBeenCalledExactlyOnceWith("first");
      expect(renderer.render).toHaveBeenCalledOnce();
      expect(otherAttempts).toBe(2);
    },
  );

  it("holds admission during the claim itself and releases it on empty or failed claims", async () => {
    const renderer = { retired: false, render: vi.fn() };
    const failure = new Error("synthetic claim failure");
    const claimNext = vi
      .fn<PdfJobStore["claimNext"]>()
      .mockResolvedValueOnce({ kind: "empty" })
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ kind: "empty" });
    const run = () => runNextPdfJob(renderer, { claimNext }, "one", execute);
    const pending = run();
    await expect(run()).resolves.toBe("busy");
    await expect(pending).resolves.toBe("empty");
    await expect(run()).rejects.toBe(failure);
    await expect(run()).resolves.toBe("empty");
    expect(claimNext).toHaveBeenCalledTimes(3);
    expect(renderer.render).not.toHaveBeenCalled();
  });

  it("admits the next job after a document failure with confirmed cleanup", async () => {
    const failure = new PdfCauseError("pdf_render_failed");
    const renderer = {
      retired: false,
      render: vi
        .fn<PdfModelRenderer["render"]>()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(new Uint8Array([1])),
    };
    const claimNext = vi.fn<PdfJobStore["claimNext"]>().mockResolvedValue({
      kind: "claimed",
      job: job("one", 1),
    });
    const run = () => runNextPdfJob(renderer, { claimNext }, "one", execute);
    await expect(run()).rejects.toBe(failure);
    await expect(run()).resolves.toBe("processed");
    expect(claimNext).toHaveBeenCalledTimes(2);
  });

  it("does not share the admission slot across independent renderers", async () => {
    const claimNext = vi.fn<PdfJobStore["claimNext"]>().mockResolvedValue({ kind: "empty" });
    const run = () =>
      runNextPdfJob({ retired: false, render: vi.fn() }, { claimNext }, "one", execute);
    await expect(Promise.all([run(), run()])).resolves.toEqual(["empty", "empty"]);
  });
});

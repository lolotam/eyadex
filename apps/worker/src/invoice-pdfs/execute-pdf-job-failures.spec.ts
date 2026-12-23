import { describe, expect, it } from "vitest";
import { PdfCleanupError, PdfProcessError } from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { PDF_LOGO_GET_MAX_MS } from "./domain/pdf-job-budget.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import { createExecutionHarness, makeJob } from "./__tests__/execute-pdf-job-fakes.ts";

describe("createPdfJobExecution failure mapping and invariants", () => {
  it.each([
    ["pdf_size_limit", new PdfCauseError("pdf_size_limit"), "size_limit", null],
    [
      "pdf_render_failed",
      new PdfCauseError("pdf_render_failed"),
      "store_unavailable",
      "pdf_render_failed",
    ],
    ["PdfCleanupError", new PdfCleanupError(), "store_unavailable", "pdf_renderer_unavailable"],
    ["pdf_busy", new PdfProcessError("pdf_busy"), "store_unavailable", null],
    ["plain Error", new Error("boom"), "store_unavailable", "pdf_failure_unmapped"],
  ] as const)("maps renderer error %s to %s / %s (g)", async (_label, thrown, code, logCode) => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setRender(async () => {
      throw thrown;
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "failed",
      code,
      logCode,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
  });

  it("keeps size_limit when the renderer is simultaneously retired (h)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const retiredRenderer = {
      retired: true,
      render: async () => {
        throw new PdfCauseError("pdf_size_limit");
      },
    };
    const result = await createPdfJobExecution(h.deps)(
      job,
      retiredRenderer,
      new AbortController().signal,
    );
    expect(result).toMatchObject({ outcome: "failed", code: "size_limit", recorded: true });
  });

  it("marks unsent and rethrows TypeError without job write on mismatched storageKey (j)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setAllocation({
      kind: "applied",
      uploadId: h.uploadId,
      state: "allocated",
      storageKey: "clinic/wrong/invoice-pdfs/wrong/key",
      uploadDeadlineAt: new Date(Date.now() + 60_000),
      uploadRemainingMs: 60_000,
    });
    await expect(
      createPdfJobExecution(h.deps)(job, h.renderer, new AbortController().signal),
    ).rejects.toBeInstanceOf(TypeError);
    expect(h.calls).toContain("markUnsent");
    expect(h.calls).not.toContain("put");
    expect(h.failures).toEqual([]);
  });

  it("sets recorded false when terminal recordFailure returns lost_lease or throws, and drains heartbeat first (k)", async () => {
    for (const impl of [
      async () => ({ kind: "lost_lease" as const }),
      async () => {
        throw new Error("terminal write failed");
      },
    ]) {
      const job = makeJob();
      const h = createExecutionHarness(job);
      let beatStarted!: () => void;
      const onBeatStarted = new Promise<void>((resolve) => {
        beatStarted = resolve;
      });
      let finishBeat!: () => void;
      const beatGate = new Promise<void>((resolve) => {
        finishBeat = resolve;
      });
      let beats = 0;
      h.setHeartbeat(async () => {
        beats += 1;
        if (beats === 1) {
          beatStarted();
          await beatGate;
        }
        return { kind: "applied" };
      });
      h.setRender(async () => {
        await onBeatStarted;
        throw new PdfCauseError("pdf_size_limit");
      });
      h.setRecordFailure(impl);

      const pending = createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
        job,
        h.renderer,
        new AbortController().signal,
      );
      await onBeatStarted;
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(h.calls.some((c) => c.startsWith("recordFailure:"))).toBe(false);

      finishBeat();
      const result = await pending;
      expect(result).toMatchObject({ outcome: "failed", code: "size_limit", recorded: false });
      const failIdx = h.calls.findIndex((c) => c.startsWith("recordFailure:"));
      const lastHbIdx = h.calls.lastIndexOf("heartbeat");
      expect(lastHbIdx).toBeGreaterThanOrEqual(0);
      expect(lastHbIdx).toBeLessThan(failIdx);
    }
  });

  it("sets uploadLeftUnresolved true when markUnknown or markUnsent answers lost_lease (l)", async () => {
    const job1 = makeJob();
    const h1 = createExecutionHarness(job1);
    h1.setPut(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });
    h1.setEvidence("unknown", async () => ({ kind: "lost_lease" }));
    expect(
      (await createPdfJobExecution(h1.deps)(job1, h1.renderer, new AbortController().signal))
        .uploadLeftUnresolved,
    ).toBe(true);

    const job2 = makeJob();
    const h2 = createExecutionHarness(job2);
    h2.setHeartbeat(async () => ({ kind: "lost_lease" }));
    h2.setEvidence("unsent", async () => ({ kind: "lost_lease" }));
    expect(
      (await createPdfJobExecution(h2.deps)(job2, h2.renderer, new AbortController().signal))
        .uploadLeftUnresolved,
    ).toBe(true);
  });

  it("records db_unavailable when inputs.read or allocateUpload throws pdf_db_unavailable (m)", async () => {
    const job1 = makeJob();
    const h1 = createExecutionHarness(job1);
    h1.deps.inputs.read = async () => {
      throw new PdfCauseError("pdf_db_unavailable");
    };
    expect(
      await createPdfJobExecution(h1.deps)(job1, h1.renderer, new AbortController().signal),
    ).toMatchObject({ outcome: "failed", code: "db_unavailable", recorded: true });

    const job2 = makeJob();
    const h2 = createExecutionHarness(job2);
    h2.deps.ledger.allocateUpload = async () => {
      throw new PdfCauseError("pdf_db_unavailable");
    };
    expect(
      await createPdfJobExecution(h2.deps)(job2, h2.renderer, new AbortController().signal),
    ).toMatchObject({ outcome: "failed", code: "db_unavailable", recorded: true });
  });

  it("rejects invalid rendererRevision, heartbeatMs or logoGetMaxMs at factory creation (n)", () => {
    const h = createExecutionHarness(makeJob());
    for (const badRev of ["", "r".repeat(251), "typst:1:1:1"]) {
      expect(() => createPdfJobExecution({ ...h.deps, rendererRevision: badRev })).toThrow(
        TypeError,
      );
    }
    for (const badMs of [0, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => createPdfJobExecution({ ...h.deps, heartbeatMs: badMs })).toThrow(TypeError);
    }
    for (const badLogoMs of [0, -1, 1.5, Number.POSITIVE_INFINITY, PDF_LOGO_GET_MAX_MS + 1]) {
      expect(() => createPdfJobExecution({ ...h.deps, logoGetMaxMs: badLogoMs })).toThrow(
        TypeError,
      );
    }
    expect(typeof createPdfJobExecution({ ...h.deps, logoGetMaxMs: PDF_LOGO_GET_MAX_MS })).toBe(
      "function",
    );
  });

  it("contains no identifiers, keys or error text in PdfJobResult (o)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const marker = "secret-synthetic-error-text";
    h.setRender(async () => {
      throw new Error(marker);
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    const serialized = JSON.stringify(result);
    for (const forbidden of [job.clinicId, job.jobId, h.uploadId, job.leaseToken, marker]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

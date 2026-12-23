import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SealedFile } from "@eyadex/secrets";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import {
  OVERSIZE_BYTES,
  createExecutionHarness,
  makeJob,
  makeSnapshot,
} from "./__tests__/execute-pdf-job-fakes.ts";

describe("createPdfJobExecution", () => {
  it("runs the contracted order and publishes a sealed artifact", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const execute = createPdfJobExecution(h.deps);
    const result = await execute(job, h.renderer, new AbortController().signal);

    expect(result).toEqual({
      outcome: "published",
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).toEqual([
      "eligibility",
      "inputs",
      "render",
      "allocateUpload",
      "heartbeat",
      "put",
      "markUploaded",
      "publish",
    ]);
    expect(h.storedPut()?.bytes.subarray(0, 8).toString("ascii")).toBe("EYADEXE1");
  });

  it("cancels ineligible clinics without reading printable inputs", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setEligibility("ineligible");
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "cancelled",
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).toEqual(["eligibility", "recordFailure:cancelled"]);
  });

  it("supersedes when render inputs are stale without rendering", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setInputs({ kind: "stale" });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "superseded",
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).toEqual(["eligibility", "inputs", "supersede"]);
  });

  it("classifies model builder exceptions as invalid_model", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const bad = makeSnapshot(job);
    h.setInputs({
      kind: "ready",
      snapshot: { ...bad, header: { ...bad.header, timezone: "Invalid/Zone" } },
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "failed",
      code: "invalid_model",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).not.toContain("render");
  });

  it("aborts without rendering when remaining work window is below PDF_RENDER_ADMISSION_MS", async () => {
    const job = makeJob({ deadlineRemainingMs: 42_000 });
    const h = createExecutionHarness(job);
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
    expect(h.calls).not.toContain("render");
  });

  it("rethrows RangeError invariant fault on impossible PDF length without writing to the job", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setRender(async () => OVERSIZE_BYTES);
    await expect(
      createPdfJobExecution(h.deps)(job, h.renderer, new AbortController().signal),
    ).rejects.toBeInstanceOf(RangeError);
    expect(h.calls).not.toContain("allocateUpload");
    expect(h.failures).toEqual([]);
  });

  it("writes nothing to storage when allocateUpload returns own_success or lost_lease", async () => {
    for (const answer of [
      {
        kind: "own_success" as const,
        uploadId: randomUUID(),
        state: "allocated" as const,
        uploadDeadlineAt: new Date(Date.now() + 60_000),
        uploadRemainingMs: 60_000,
      },
      { kind: "lost_lease" as const },
    ]) {
      const job = makeJob();
      const h = createExecutionHarness(job);
      h.setAllocation(answer);
      const result = await createPdfJobExecution(h.deps)(
        job,
        h.renderer,
        new AbortController().signal,
      );
      expect(result).toEqual({
        outcome: "failed",
        code: "store_unavailable",
        logCode: null,
        recorded: true,
        spoolLeftBehind: false,
        uploadLeftUnresolved: false,
      });
      expect(h.calls).not.toContain("put");
    }
  });

  it("marks unsent when aborted before PUT and leaves uploadLeftUnresolved false", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const stopping = new AbortController();
    h.setHeartbeat(async () => {
      stopping.abort();
      return { kind: "applied" };
    });
    const result = await createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal);
    expect(result).toEqual({
      outcome: "failed",
      code: "lease_expired",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: false,
    });
    expect(h.calls).toContain("markUnsent");
    expect(h.calls).not.toContain("put");
  });

  it("marks unknown and sets uploadLeftUnresolved true when PUT rejects", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setPut(async () => {
      throw new PdfCauseError("pdf_store_unavailable");
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toEqual({
      outcome: "failed",
      code: "store_unavailable",
      logCode: null,
      recorded: true,
      spoolLeftBehind: false,
      uploadLeftUnresolved: true,
    });
    expect(h.calls).toContain("markUnknown");
  });

  it("sets spoolLeftBehind true when sealed file disposal fails", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const origCreate = SealedFile.create;
    SealedFile.create = async (...args) => {
      const file = await origCreate(...args);
      const origDispose = file.dispose.bind(file);
      file.dispose = async () => {
        await origDispose();
        throw new Error("synthetic dispose failure");
      };
      return file;
    };
    try {
      const result = await createPdfJobExecution(h.deps)(
        job,
        h.renderer,
        new AbortController().signal,
      );
      expect(result.outcome).toBe("published");
      expect(result.spoolLeftBehind).toBe(true);
    } finally {
      SealedFile.create = origCreate;
    }
  });

  it("maps publish refusal outcomes to superseded, cancelled, untouched and lease_lost", async () => {
    const cases = [
      [{ kind: "own_success" as const }, "published", null],
      [{ kind: "refused" as const, reason: "stale" as const }, "superseded", "supersede"],
      [
        { kind: "refused" as const, reason: "ineligible" as const },
        "cancelled",
        "recordFailure:cancelled",
      ],
      [{ kind: "refused" as const, reason: "renderer_mismatch" as const }, "untouched", null],
      [{ kind: "lost_lease" as const }, "lease_lost", null],
    ] as const;

    for (const [answer, outcome, expectedCall] of cases) {
      const job = makeJob();
      const h = createExecutionHarness(job);
      h.setPublish(answer);
      const result = await createPdfJobExecution(h.deps)(
        job,
        h.renderer,
        new AbortController().signal,
      );
      expect(result.outcome).toBe(outcome);
      if (expectedCall !== null) expect(h.calls).toContain(expectedCall);
      else {
        expect(h.calls).not.toContain("supersede");
        expect(h.calls.some((c) => c.startsWith("recordFailure"))).toBe(false);
      }
    }
  });

  it("writes nothing to the job when heartbeat reports lost_lease during render (D2)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    let markLost!: () => void;
    const lost = new Promise<void>((resolve) => {
      markLost = resolve;
    });
    h.setHeartbeat(async () => {
      markLost();
      return { kind: "lost_lease" };
    });
    h.setRender(async () => {
      await lost;
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });
    const result = await createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result.outcome).toBe("lease_lost");
    expect(h.calls).not.toContain("allocateUpload");
    expect(h.failures).toEqual([]);
  });
});

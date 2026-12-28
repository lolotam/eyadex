import { describe, expect, it } from "vitest";
import { PdfProcessError } from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import type { PdfFenceAnswer } from "./ports/pdf-job-store.ts";
import { createExecutionHarness, makeJob } from "./__tests__/execute-pdf-job-fakes.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createPdfJobExecution lost-lease precedence (B)", () => {
  it("reports lease_lost with no recordFailure when stopping aborts before a beat reports lost_lease (B1)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const stopping = new AbortController();
    const beatLost = deferred<void>();
    h.setHeartbeat(async () => {
      beatLost.resolve();
      return { kind: "lost_lease" };
    });
    h.setRender(async () => {
      stopping.abort();
      await beatLost.promise;
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });

    const result = await createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      stopping.signal,
    );
    expect(result.outcome).toBe("lease_lost");
    expect(h.calls.some((c) => c.startsWith("recordFailure"))).toBe(false);
    expect(h.calls).not.toContain("allocateUpload");
  });

  it("reports lease_lost with no recordFailure when render rejects after heartbeat lost the lease (B2)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const beatLost = deferred<void>();
    h.setHeartbeat(async () => {
      beatLost.resolve();
      return { kind: "lost_lease" };
    });
    h.setRender(async () => {
      await beatLost.promise;
      throw new PdfProcessError("pdf_render_failed");
    });

    const result = await createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result.outcome).toBe("lease_lost");
    expect(h.calls.some((c) => c.startsWith("recordFailure"))).toBe(false);
  });

  it("reports lease_lost with no recordFailure when an in-flight beat answers lost_lease while failing (B3)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const putEntered = deferred<void>();
    const beatStarted = deferred<void>();
    const beatGate = deferred<PdfFenceAnswer>();
    h.setHeartbeat(async () => {
      if (!putEnteredFlag) return { kind: "applied" };
      beatStarted.resolve();
      return beatGate.promise;
    });
    let putEnteredFlag = false;
    h.setPut(async () => {
      putEnteredFlag = true;
      putEntered.resolve();
      await beatStarted.promise;
      throw new PdfCauseError("pdf_store_unavailable");
    });

    const pending = createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      new AbortController().signal,
    );
    await putEntered.promise;
    await beatStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.calls.some((c) => c.startsWith("recordFailure"))).toBe(false);
    beatGate.resolve({ kind: "lost_lease" });

    const result = await pending;
    expect(result.outcome).toBe("lease_lost");
    expect(h.calls.some((c) => c.startsWith("recordFailure"))).toBe(false);
  });

  it("reports lease_lost with no write for a cancel plan when the lease is lost before writing (B4)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const beatStarted = deferred<void>();
    const beatGate = deferred<PdfFenceAnswer>();
    h.setHeartbeat(async () => {
      beatStarted.resolve();
      return beatGate.promise;
    });
    h.deps.eligibility.eligible = async () => {
      await beatStarted.promise;
      return "ineligible";
    };

    const pending = createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      new AbortController().signal,
    );
    await beatStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    beatGate.resolve({ kind: "lost_lease" });

    const result = await pending;
    expect(result.outcome).toBe("lease_lost");
    expect(h.calls.some((c) => c.startsWith("recordFailure"))).toBe(false);
  });

  it("reports lease_lost with no write for a supersede plan when the lease is lost before writing (B4)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const beatStarted = deferred<void>();
    const beatGate = deferred<PdfFenceAnswer>();
    h.setHeartbeat(async () => {
      beatStarted.resolve();
      return beatGate.promise;
    });
    h.deps.inputs.read = async () => {
      await beatStarted.promise;
      return { kind: "stale" };
    };

    const pending = createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      new AbortController().signal,
    );
    await beatStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    beatGate.resolve({ kind: "lost_lease" });

    const result = await pending;
    expect(result.outcome).toBe("lease_lost");
    expect(h.calls).not.toContain("supersede");
  });

  it("keeps published when a beat reports lost_lease after publish answered applied (B5)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const beatStarted = deferred<void>();
    const beatGate = deferred<PdfFenceAnswer>();
    const publishEntered = deferred<void>();
    let publishEnteredFlag = false;
    h.setHeartbeat(async () => {
      if (!publishEnteredFlag) return { kind: "applied" };
      beatStarted.resolve();
      return beatGate.promise;
    });
    h.deps.ledger.publish = async () => {
      publishEnteredFlag = true;
      publishEntered.resolve();
      await beatStarted.promise;
      return { kind: "applied" };
    };

    const pending = createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
      job,
      h.renderer,
      new AbortController().signal,
    );
    await publishEntered.promise;
    await beatStarted.promise;
    // Wait one tick so publish has returned its `applied` plan and finish() is draining the beat.
    await new Promise((resolve) => setImmediate(resolve));
    beatGate.resolve({ kind: "lost_lease" });

    const result = await pending;
    expect(result.outcome).toBe("published");
  });

  it("still rethrows an invariant fault after cleanup even when the lease is lost (B5)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const beatLost = deferred<void>();
    const allocEntered = deferred<void>();
    h.setHeartbeat(async () => {
      await allocEntered.promise;
      beatLost.resolve();
      return { kind: "lost_lease" };
    });
    h.deps.ledger.allocateUpload = async () => {
      allocEntered.resolve();
      await beatLost.promise;
      return {
        kind: "applied",
        uploadId: h.uploadId,
        state: "allocated",
        storageKey: "clinic/wrong/invoice-pdfs/wrong/key",
        uploadDeadlineAt: new Date(Date.now() + 60_000),
        uploadRemainingMs: 60_000,
      };
    };

    await expect(
      createPdfJobExecution({ ...h.deps, heartbeatMs: 1 })(
        job,
        h.renderer,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(TypeError);
    expect(h.calls).toContain("markUnsent");
    expect(h.calls).not.toContain("put");
  });
});

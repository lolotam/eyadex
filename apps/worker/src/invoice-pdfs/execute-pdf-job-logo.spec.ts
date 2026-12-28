import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { PdfCauseError } from "./domain/pdf-artifact.ts";
import { PDF_LOGO_GET_MAX_MS } from "./domain/pdf-job-budget.ts";
import { createPdfJobExecution } from "./execute-pdf-job.ts";
import {
  createExecutionHarness,
  makeJob,
  makeSnapshot,
} from "./__tests__/execute-pdf-job-fakes.ts";

async function withIsolatedTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const previous = process.env["TMPDIR"];
  const dir = await mkdtemp(join(tmpdir(), "eyadex-exec-logo-"));
  process.env["TMPDIR"] = dir;
  try {
    return await fn(dir);
  } finally {
    if (previous === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

describe("createPdfJobExecution logo handling (i)", () => {
  it("skips logo fetch when logoKey is null and returns null from prepareLogo", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setInputs({ kind: "ready", snapshot: makeSnapshot(job, null) });
    let prepared: unknown = "unset";
    h.setRender(async (_model, prepareLogo) => {
      prepared = await prepareLogo?.();
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result.outcome).toBe("published");
    expect(prepared).toBeNull();
    expect(h.calls).not.toContain("logo");
  });

  it("caps logo timeout by min(PDF_LOGO_GET_MAX_MS, budget.workMs(now)) and cleans up the logo directory", async () => {
    await withIsolatedTmp(async (dir) => {
      // Case 1: full budget -> PDF_LOGO_GET_MAX_MS wins (10_000 < 30_000).
      const job1 = makeJob({ deadlineRemainingMs: 60_000 });
      const h1 = createExecutionHarness(job1);
      const logoKey1 = `clinic/${job1.clinicId}/logo/${randomUUID()}`;
      h1.setInputs({ kind: "ready", snapshot: makeSnapshot(job1, logoKey1) });
      const seenTimeouts1: number[] = [];
      h1.setLogo(async (_c, _k, _s, timeoutMs) => {
        seenTimeouts1.push(timeoutMs);
        return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
      });
      expect(
        (await createPdfJobExecution(h1.deps)(job1, h1.renderer, new AbortController().signal))
          .outcome,
      ).toBe("published");
      expect(seenTimeouts1).toEqual([PDF_LOGO_GET_MAX_MS]);
      expect(seenTimeouts1[0]).toBeLessThan(30_000);
      expect(await readdir(dir)).toEqual([]);

      // Case 2: tight budget (remaining work < PDF_LOGO_GET_MAX_MS) -> workMs wins.
      const job2 = makeJob({ deadlineRemainingMs: 60_000 });
      const h2 = createExecutionHarness(job2);
      const logoKey2 = `clinic/${job2.clinicId}/logo/${randomUUID()}`;
      h2.setInputs({ kind: "ready", snapshot: makeSnapshot(job2, logoKey2) });
      const seenTimeouts2: number[] = [];
      h2.setRender(async (_model, prepareLogo) => {
        // Move clock so workMs = 60_000 - 500 - 5_000 - 50_000 = 4_500 (entry=1_000).
        h2.setNow(51_000);
        const logo = await prepareLogo?.();
        await logo?.dispose();
        return new Uint8Array(Buffer.from("%PDF-1.7"));
      });
      h2.setLogo(async (_c, _k, _s, timeoutMs) => {
        seenTimeouts2.push(timeoutMs);
        return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
      });
      expect(
        (await createPdfJobExecution(h2.deps)(job2, h2.renderer, new AbortController().signal))
          .outcome,
      ).toBe("published");
      expect(seenTimeouts2).toEqual([4_500]);
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it.each([
    ["pdf_store_unavailable", "store_unavailable"],
    ["pdf_invalid_model", "invalid_model"],
  ] as const)("maps logo error %s to %s", async (cause, expectedCode) => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    h.setInputs({
      kind: "ready",
      snapshot: makeSnapshot(job, `clinic/${job.clinicId}/logo/${randomUUID()}`),
    });
    h.setLogo(async () => {
      throw new PdfCauseError(cause);
    });
    const result = await createPdfJobExecution(h.deps)(
      job,
      h.renderer,
      new AbortController().signal,
    );
    expect(result).toMatchObject({ outcome: "failed", code: expectedCode, recorded: true });
  });

  it("refuses prepareLogo once the attempt is stopping without fetching a logo (y)", async () => {
    const job = makeJob();
    const h = createExecutionHarness(job);
    const stopping = new AbortController();
    h.setInputs({
      kind: "ready",
      snapshot: makeSnapshot(job, `clinic/${job.clinicId}/logo/${randomUUID()}`),
    });
    let logoError: unknown;
    h.setRender(async (_model, prepareLogo) => {
      stopping.abort();
      try {
        await prepareLogo?.();
      } catch (error) {
        logoError = error;
      }
      return new Uint8Array(Buffer.from("%PDF-1.7"));
    });

    const result = await createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal);
    expect(logoError).toBeInstanceOf(PdfCauseError);
    expect((logoError as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
    expect(h.calls).not.toContain("logo");
    expect(h.calls).not.toContain("allocateUpload");
    expect(result).toMatchObject({ outcome: "failed", code: "lease_expired", recorded: true });
  });

  it("writes no logo file when the attempt stops while logos.get is in flight (E2)", async () => {
    await withIsolatedTmp(async (dir) => {
      const job = makeJob();
      const h = createExecutionHarness(job);
      const stopping = new AbortController();
      h.setInputs({
        kind: "ready",
        snapshot: makeSnapshot(job, `clinic/${job.clinicId}/logo/${randomUUID()}`),
      });
      let resolveFetch!: (bytes: Buffer) => void;
      const fetchStarted = new Promise<void>((resolve) => {
        h.setLogo(async () => {
          resolve();
          return new Promise<Buffer>((res) => {
            resolveFetch = res;
          });
        });
      });
      let logoError: unknown;
      h.setRender(async (_model, prepareLogo) => {
        const logoPromise = prepareLogo?.();
        await fetchStarted;
        stopping.abort();
        resolveFetch(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]));
        try {
          await logoPromise;
        } catch (error) {
          logoError = error;
        }
        return new Uint8Array(Buffer.from("%PDF-1.7"));
      });

      const result = await createPdfJobExecution(h.deps)(job, h.renderer, stopping.signal);
      expect(logoError).toBeInstanceOf(PdfCauseError);
      expect((logoError as PdfCauseError).pdfCause).toBe("pdf_lease_aborted");
      expect(await readdir(dir)).toEqual([]);
      expect(result).toMatchObject({ outcome: "failed", code: "lease_expired", recorded: true });
    });
  });
});

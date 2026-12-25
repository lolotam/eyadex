import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryPdfProcess, PdfCleanupError, PdfProcessError } from "./pdf-process.ts";

// The kernel probe is the only observable of an unconfirmed group exit, so a test
// must own it to prove that capacity whose cleanup is unconfirmed is never reused.
// The default stays the real probe: on Linux every other case still exercises the kernel.
const group = vi.hoisted(() => ({
  gone: vi.fn(),
  real: undefined as undefined | ((pid: number) => Promise<boolean>),
}));
vi.mock("./pdf-process-group.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pdf-process-group.ts")>();
  group.real = actual.pdfProcessGroupGone;
  return { pdfProcessGroupGone: group.gone };
});

const node = (runner: MemoryPdfProcess, code: string) =>
  runner.run(process.execPath, ["-e", code], new Uint8Array());

describe("bounded PDF process limits", () => {
  beforeEach(() => {
    group.gone.mockReset();
    group.gone.mockImplementation(group.real!);
  });
  afterEach(() => vi.restoreAllMocks());

  it("exposes the effective default limits", () => {
    expect(new MemoryPdfProcess().limits).toEqual({
      executionMs: 5000,
      queueMs: 2000,
      outputBytes: 5_242_880,
      cleanupMs: 1000,
    });
  });

  it("keeps the validated bounds immutable after construction", () => {
    const runner = new MemoryPdfProcess({ executionMs: 30_000 });
    expect(() => {
      (runner.limits as { executionMs: number }).executionMs = 1;
    }).toThrow(TypeError);
    expect(runner.limits.executionMs).toBe(30_000);
  });

  it.each([{ executionMs: 5_001 }, { executionMs: 60_000 }])("accepts %o", (limits) => {
    expect(new MemoryPdfProcess(limits).limits).toMatchObject(limits);
  });

  it.each([
    { executionMs: 60_001 },
    { queueMs: 2_001 },
    { outputBytes: 5_242_881 },
    { cleanupMs: 1_001 },
    { executionMs: 0 },
    { queueMs: 0 },
    { outputBytes: 0 },
    { cleanupMs: 0 },
    { executionMs: 1.5 },
    { executionMs: Number.NaN },
    { executionMs: Number.POSITIVE_INFINITY },
  ])("refuses %o", (limits) => {
    expect(() => new MemoryPdfProcess(limits)).toThrow(PdfProcessError);
    expect(() => new MemoryPdfProcess(limits)).toThrow("pdf_render_failed");
  });

  it("keeps the boundary byte inside the contract and names the next one", async () => {
    const runner = new MemoryPdfProcess({ outputBytes: 1024 });
    const exact = await node(runner, "require('node:fs').writeSync(1, Buffer.alloc(1024))");
    expect(Buffer.from(exact)).toHaveLength(1024);
    await expect(
      node(runner, "require('node:fs').writeSync(1, Buffer.alloc(1025))"),
    ).rejects.toMatchObject({ code: "pdf_size_limit" });
  });

  it("kills a child at the default execution bound", { timeout: 15_000 }, async () => {
    await expect(node(new MemoryPdfProcess(), "setInterval(()=>{},1000)")).rejects.toMatchObject({
      code: "pdf_render_failed",
    });
  });

  it("still reports a fixed code for a non-zero exit and a missing binary", async () => {
    const runner = new MemoryPdfProcess();
    await expect(node(runner, "process.exit(7)")).rejects.toMatchObject({
      code: "pdf_render_failed",
      exitCode: 7,
    });
    expect(runner.retired).toBe(false);
    await expect(
      new MemoryPdfProcess().run("/synthetic/missing-binary", [], new Uint8Array()),
    ).rejects.toMatchObject({ code: "pdf_render_failed" });
  });

  it("refuses new work after an unconfirmed cleanup", async () => {
    const runner = new MemoryPdfProcess({ cleanupMs: 20 });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await expect(
      runner.runPrepared(async () => ({
        binary: process.execPath,
        args: ["-e", ""],
        input: new Uint8Array(),
        dispose: () => pending,
      })),
    ).rejects.toBeInstanceOf(PdfCleanupError);
    expect(runner.retired).toBe(true);
    await expect(node(runner, "")).rejects.toBeInstanceOf(PdfCleanupError);
    finish();
  });

  it("stays retired even after a timed-out preparation disposes its late result", async () => {
    const runner = new MemoryPdfProcess({ executionMs: 15 });
    let finish!: () => void;
    let onDispose!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const disposed = new Promise<void>((resolve) => {
      onDispose = resolve;
    });
    await expect(
      runner.runPrepared(async () => {
        await pending;
        return {
          binary: process.execPath,
          args: [],
          input: new Uint8Array(),
          dispose: async () => onDispose(),
        };
      }),
    ).rejects.toBeInstanceOf(PdfCleanupError);
    expect(runner.retired).toBe(true);
    finish();
    await disposed;
    expect(runner.retired).toBe(true);
  });

  it("keeps the child failure and retires when disposal also fails", async () => {
    const runner = new MemoryPdfProcess();
    await expect(
      runner.runPrepared(async () => ({
        binary: process.execPath,
        args: ["-e", "process.exit(7)"],
        input: new Uint8Array(),
        dispose: async () => {
          throw new Error("synthetic disposal failure");
        },
      })),
    ).rejects.toMatchObject({ code: "pdf_render_failed", exitCode: 7 });
    expect(runner.retired).toBe(true);
  });

  it("refuses new work after an unconfirmed group exit", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    group.gone.mockResolvedValue(false);
    const runner = new MemoryPdfProcess();
    // A render that completed but whose group is unconfirmed must not be delivered.
    await expect(node(runner, "process.stdout.write('ok')")).rejects.toBeInstanceOf(
      PdfCleanupError,
    );
    expect(group.gone).toHaveBeenCalledTimes(1);
    await expect(node(runner, "")).rejects.toBeInstanceOf(PdfCleanupError);
  });

  it("keeps a size overflow terminal when its group exit is unconfirmed", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    group.gone.mockResolvedValue(false);
    const runner = new MemoryPdfProcess({ outputBytes: 1024 });
    await expect(
      node(runner, "require('node:fs').writeSync(1, Buffer.alloc(2048))"),
    ).rejects.toMatchObject({ code: "pdf_size_limit" });
    expect(runner.retired).toBe(true);
  });

  it("keeps a failure classified when its group exit is unconfirmed", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    group.gone.mockResolvedValue(false);
    const runner = new MemoryPdfProcess();
    await expect(node(runner, "process.exit(7)")).rejects.toMatchObject({
      code: "pdf_render_failed",
      exitCode: 7,
    });
    await expect(node(runner, "")).rejects.toBeInstanceOf(PdfCleanupError);
  });

  it("delivers a sibling pipeline that reaped its own group", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    group.gone.mockImplementationOnce(async () => false).mockImplementation(async () => true);
    const runner = new MemoryPdfProcess();
    const poisoned = node(runner, "process.exit(7)");
    // Preparation waits for the poisoning pipeline, so its group probe is the first
    // call and no wall-clock margin decides which child settles first.
    const healthy = runner.runPrepared(async () => {
      await poisoned.catch(() => undefined);
      return {
        binary: process.execPath,
        args: ["-e", "process.stdout.write('ok')"],
        input: new Uint8Array(),
      };
    });
    await expect(poisoned).rejects.toMatchObject({ code: "pdf_render_failed" });
    expect(runner.retired).toBe(true);
    expect(Buffer.from(await healthy).toString()).toBe("ok");
    expect(runner.retired).toBe(true);
    await expect(node(runner, "")).rejects.toBeInstanceOf(PdfCleanupError);
  });
});

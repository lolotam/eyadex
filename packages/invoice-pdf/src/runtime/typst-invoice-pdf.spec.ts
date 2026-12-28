import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvoicePdfModel } from "../index.ts";
import { MemoryPdfProcess, PdfCleanupError, PdfProcessError } from "./pdf-process.ts";
import { TypstInvoicePdfRenderer } from "./typst-invoice-pdf.ts";

const policy = vi.hoisted(() => ({ assert: vi.fn() }));
vi.mock("./pdf-dump-policy.ts", () => ({ assertPdfDumpPolicy: policy.assert }));
const paths = {
  script: "/app/render.mjs",
  typst: "/bin/typst",
  qpdf: "/bin/qpdf",
  fonts: "/fonts",
  root: "/root",
};
const model = { patientName: "synthetic-document" } as InvoicePdfModel;

describe("shared Typst orchestration", () => {
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    policy.assert.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(Object.keys(paths))("refuses a relative %s path at construction", (key) => {
    expect(() => new TypstInvoicePdfRenderer({ ...paths, [key]: "relative" })).toThrow(
      "pdf_render_failed",
    );
  });

  it("refuses non-Linux and dump policy before touching the model or logo", async () => {
    const logo = vi.fn();
    const toJSON = vi.fn();
    const input = { toJSON } as unknown as InvoicePdfModel;
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    await expect(new TypstInvoicePdfRenderer(paths).render(input, logo)).rejects.toThrow(
      "pdf_render_failed",
    );
    expect(policy.assert).not.toHaveBeenCalled();
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    policy.assert.mockImplementation(() => {
      throw new Error("policy-refused");
    });
    await expect(new TypstInvoicePdfRenderer(paths).render(input, logo)).rejects.toThrow(
      "policy-refused",
    );
    expect(logo).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
  });

  it("defers preparation to admission and keeps the exact payload off argv", async () => {
    const dispose = vi.fn(async () => {});
    const logo = vi.fn(async () => ({ root: "/private", name: "logo.png", dispose }));
    const toJSON = vi.fn(() => model);
    let prepare: Parameters<MemoryPdfProcess["runPrepared"]>[0] | undefined;
    vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (callback) => {
      prepare = callback;
      return new Uint8Array();
    });
    await new TypstInvoicePdfRenderer(paths).render({ toJSON } as unknown as InvoicePdfModel, logo);
    expect(logo).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    const job = await prepare!();
    expect(job.binary).toBe(process.execPath);
    expect(job.args).toEqual([
      paths.script,
      JSON.stringify({
        typst: paths.typst,
        qpdf: paths.qpdf,
        fonts: paths.fonts,
        root: "/private",
        executionMs: 5000,
        outputBytes: 5_242_880,
        logoFile: "logo.png",
      }),
    ]);
    expect(Buffer.from(job.input).toString()).toBe(JSON.stringify(model));
    expect(job.args.join()).not.toContain(model.patientName);
    expect(job.dispose).toBe(dispose);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("disposes once if serialization fails before transfer", async () => {
    const dispose = vi.fn(async () => {});
    vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (prepare) => {
      await prepare();
      return new Uint8Array();
    });
    const invalid = {
      toJSON() {
        throw new Error("synthetic-serialization-failure");
      },
    } as unknown as InvoicePdfModel;
    await expect(
      new TypstInvoicePdfRenderer(paths).render(invalid, async () => ({
        root: "/private",
        name: "logo.png",
        dispose,
      })),
    ).rejects.toThrow("synthetic-serialization-failure");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("retires the renderer when logo cleanup rejects during serialization failure", async () => {
    const dispose = vi.fn(async () => {
      throw new Error("synthetic-disposal-failure");
    });
    const invalid = {
      toJSON() {
        throw new Error("synthetic-serialization-failure");
      },
    } as unknown as InvoicePdfModel;
    const renderer = new TypstInvoicePdfRenderer(paths);
    expect(renderer.retired).toBe(false);
    await expect(
      renderer.render(invalid, async () => ({
        root: "/private",
        name: "logo.png",
        dispose,
      })),
    ).rejects.toBeInstanceOf(PdfCleanupError);
    expect(dispose).toHaveBeenCalledOnce();
    expect(renderer.retired).toBe(true);
  });

  it("never prepares a logo after admission refusal", async () => {
    const logo = vi.fn();
    vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockRejectedValue(new Error("pdf_busy"));
    await expect(new TypstInvoicePdfRenderer(paths).render(model, logo)).rejects.toThrow(
      "pdf_busy",
    );
    expect(logo).not.toHaveBeenCalled();
  });

  it.each([
    ["no logo callback", undefined],
    ["a logo callback resolving null", async () => null],
  ] as const)(
    "keeps the deployment root and no logo handle with %s",
    async (_case, prepareLogo) => {
      let prepare: Parameters<MemoryPdfProcess["runPrepared"]>[0] | undefined;
      vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (callback) => {
        prepare = callback;
        return new Uint8Array();
      });
      await new TypstInvoicePdfRenderer(paths).render(model, prepareLogo);
      const job = await prepare!();
      expect(JSON.parse(job.args[1]!)).toEqual({
        typst: paths.typst,
        qpdf: paths.qpdf,
        fonts: paths.fonts,
        root: paths.root,
        executionMs: 5000,
        outputBytes: 5_242_880,
      });
      expect(job.dispose).toBeUndefined();
    },
  );

  it("forwards the constructor limits into the child contract", async () => {
    let prepare: Parameters<MemoryPdfProcess["runPrepared"]>[0] | undefined;
    vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (callback) => {
      prepare = callback;
      return new Uint8Array();
    });
    await new TypstInvoicePdfRenderer(paths, { executionMs: 30_000 }).render(model);
    const job = await prepare!();
    expect(job.args).toEqual([
      paths.script,
      JSON.stringify({
        typst: paths.typst,
        qpdf: paths.qpdf,
        fonts: paths.fonts,
        root: paths.root,
        executionMs: 30_000,
        outputBytes: 5_242_880,
      }),
    ]);
  });

  it("names the child's own oversize sentinel as a size limit", async () => {
    vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockRejectedValue(
      new PdfProcessError("pdf_render_failed", 21),
    );
    await expect(new TypstInvoicePdfRenderer(paths).render(model)).rejects.toMatchObject({
      code: "pdf_size_limit",
      exitCode: 21,
    });
  });

  it("exposes retirement alongside the terminal bridge sentinel on the same call", async () => {
    const run = MemoryPdfProcess.prototype.runPrepared;
    vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(function (
      this: MemoryPdfProcess,
    ) {
      return run.call(this, async () => ({
        binary: process.execPath,
        args: ["-e", "process.exit(21)"],
        input: new Uint8Array(),
        dispose: async () => {
          throw new Error("synthetic disposal failure");
        },
      }));
    });
    const renderer = new TypstInvoicePdfRenderer(paths);
    expect(renderer.retired).toBe(false);
    await expect(renderer.render(model)).rejects.toMatchObject({
      code: "pdf_size_limit",
      exitCode: 21,
    });
    expect(renderer.retired).toBe(true);
  });

  it.each([
    ["relative root", "private", "logo.png"],
    ["empty name", "/private", ""],
    ["dot name", "/private", "."],
    ["parent name", "/private", ".."],
    ["parent traversal", "/private", "../other.png"],
    ["forward slash", "/private", "a/b.png"],
    ["backslash", "/private", "a\\b.png"],
    ["NUL in root", "/private\u0000/x", "logo.png"],
    ["NUL in name", "/private", "logo.png\u0000extra"],
    ["non-string root", 42 as unknown as string, "logo.png"],
    ["non-string name", "/private", 42 as unknown as string],
  ])(
    "rejects a prepared logo with %s after disposing once without retiring (#195)",
    async (_label, root, name) => {
      const dispose = vi.fn(async () => {});
      const renderer = new TypstInvoicePdfRenderer(paths);
      let returnedJob = false;
      vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (prepare) => {
        await prepare();
        returnedJob = true;
        return new Uint8Array();
      });
      const failure = await renderer
        .render(model, async () => ({ root, name, dispose }))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PdfProcessError);
      expect((failure as PdfProcessError).code).toBe("pdf_render_failed");
      expect(returnedJob).toBe(false);
      expect(dispose).toHaveBeenCalledOnce();
      expect(renderer.retired).toBe(false);
    },
  );

  it("leaves every other process rejection unchanged", async () => {
    const runPrepared = vi.spyOn(MemoryPdfProcess.prototype, "runPrepared");
    for (const rejection of [
      new PdfProcessError("pdf_busy"),
      new PdfProcessError("pdf_busy", 21),
      new PdfProcessError("pdf_render_failed"),
      new PdfProcessError("pdf_render_failed", 1),
      new PdfProcessError("pdf_render_failed", 3),
      new PdfProcessError("pdf_render_failed", 4),
      new PdfCleanupError(),
      new PdfProcessError("pdf_size_limit"),
    ]) {
      runPrepared.mockRejectedValue(rejection);
      await expect(new TypstInvoicePdfRenderer(paths).render(model)).rejects.toBe(rejection);
    }
  });
});

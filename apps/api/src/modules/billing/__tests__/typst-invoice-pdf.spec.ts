import { afterEach, expect, it, vi } from "vitest";
import { MemoryPdfProcess } from "@eyadex/invoice-pdf/runtime";
import type { InvoicePdfModel } from "../domain/invoice-pdf-model.ts";
import { TypstInvoicePdfRenderer } from "../rendering/typst-invoice-pdf.ts";

const mocks = vi.hoisted(() => ({ logo: vi.fn() }));
vi.mock("node:fs", () => ({
  readFileSync: (path: string) =>
    path.endsWith("limits") ? "Max core file size 0 0 bytes" : "core",
}));
vi.mock("../rendering/pdf-logo-file.ts", () => ({ pdfLogoFile: mocks.logo }));
afterEach(() => {
  vi.restoreAllMocks();
  mocks.logo.mockReset();
});

// The runtime's refusals, payload shape, argv/stdin split and single-owner disposal are covered by
// packages/invoice-pdf/src/runtime/typst-invoice-pdf.spec.ts. What stays here is what only this
// adapter owns: the four-key constructor its callers already pass, the script it resolves itself,
// and the wiring to its own logo helper.
it("keeps the four-key constructor and never loads a logo before admission", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const load = vi.fn();
  const renderer = new TypstInvoicePdfRenderer({
    typst: "/typst",
    qpdf: "/qpdf",
    fonts: "/fonts",
    root: "/root",
  });
  await expect(renderer.render({} as InvoicePdfModel, load)).rejects.toThrow("pdf_render_failed");
  expect(load).not.toHaveBeenCalled();
  expect(mocks.logo).not.toHaveBeenCalled();
});

it("resolves its own render script and wires the API logo helper into the job", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  mocks.logo.mockResolvedValue({
    root: "/private",
    name: "logo.png",
    dispose: vi.fn(async () => {}),
  });
  const load = vi.fn(async () => Buffer.from("synthetic-logo"));
  const model = { patientName: "synthetic-document" } as InvoicePdfModel;
  vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (prepare) => {
    expect(load).not.toHaveBeenCalled();
    const job = await prepare();
    expect(job.args[0]?.replaceAll("\\", "/")).toMatch(
      /apps\/api\/assets\/invoice-pdf\/render.mjs$/,
    );
    expect(JSON.parse(job.args[1]!)).toMatchObject({ root: "/private", logoFile: "logo.png" });
    await job.dispose?.();
    return Buffer.from("synthetic-pdf");
  });
  const renderer = new TypstInvoicePdfRenderer({
    typst: "/typst",
    qpdf: "/qpdf",
    fonts: "/fonts",
    root: "/root",
  });
  expect(Buffer.from(await renderer.render(model, load)).toString()).toBe("synthetic-pdf");
  expect(load).toHaveBeenCalledOnce();
  expect(mocks.logo).toHaveBeenCalledOnce();
});

it("skips the API logo helper when the caller has no logo", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const load = vi.fn(async () => null);
  const model = { patientName: "synthetic-document" } as InvoicePdfModel;
  vi.spyOn(MemoryPdfProcess.prototype, "runPrepared").mockImplementation(async (prepare) => {
    const job = await prepare();
    expect(JSON.parse(job.args[1]!)).not.toHaveProperty("logoFile");
    expect(job.dispose).toBeUndefined();
    return Buffer.from("synthetic-pdf");
  });
  const renderer = new TypstInvoicePdfRenderer({
    typst: "/typst",
    qpdf: "/qpdf",
    fonts: "/fonts",
    root: "/root",
  });
  expect(Buffer.from(await renderer.render(model, load)).toString()).toBe("synthetic-pdf");
  expect(load).toHaveBeenCalledOnce();
  expect(mocks.logo).not.toHaveBeenCalled();
});

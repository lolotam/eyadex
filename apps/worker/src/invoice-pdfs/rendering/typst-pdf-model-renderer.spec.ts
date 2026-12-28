import { beforeEach, describe, expect, it, vi } from "vitest";

import type { InvoicePdfModel } from "@eyadex/invoice-pdf";
import {
  PdfCleanupError,
  PdfProcessError,
  type PdfProcessLimits,
  type TypstPdfRuntimePaths,
} from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { TypstPdfModelRenderer } from "./typst-pdf-model-renderer.ts";

// The runtime renderer refuses a non-Linux host and the image's dump policy, so the adapter is
// observed through a subclass: construction stays the real one, `render` records what it received.
const runtime = vi.hoisted(() => ({
  paths: [] as TypstPdfRuntimePaths[],
  limits: [] as Partial<PdfProcessLimits>[],
  renderArgs: [] as unknown[][],
  bytes: new Uint8Array([1, 2, 3]),
  failure: undefined as unknown,
  retired: false,
}));

vi.mock("@eyadex/invoice-pdf/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@eyadex/invoice-pdf/runtime")>();
  type RenderArgs = Parameters<InstanceType<typeof actual.TypstInvoicePdfRenderer>["render"]>;
  class Recording extends actual.TypstInvoicePdfRenderer {
    override get retired(): boolean {
      return runtime.retired;
    }

    constructor(paths: TypstPdfRuntimePaths, limits: Partial<PdfProcessLimits> = {}) {
      super(paths, limits);
      runtime.paths.push(paths);
      runtime.limits.push(limits);
    }

    override async render(...args: RenderArgs): Promise<Uint8Array> {
      runtime.renderArgs.push(args);
      if (runtime.failure !== undefined) throw runtime.failure;
      return runtime.bytes;
    }
  }
  return { ...actual, TypstInvoicePdfRenderer: Recording };
});

const paths: TypstPdfRuntimePaths = {
  script: "/app/assets/invoice-pdf/render.mjs",
  typst: "/usr/local/bin/typst",
  qpdf: "/usr/local/bin/qpdf",
  fonts: "/app/assets/fonts",
  root: "/pdf-root",
};
const model = { patientName: "synthetic-document" } as InvoicePdfModel;
const RENDER_BOUND_MS = 30_000;

const refusalOf = async (renderer: TypstPdfModelRenderer): Promise<unknown> => {
  try {
    await renderer.render(model);
  } catch (thrown) {
    return thrown;
  }
  return undefined;
};

describe("TypstPdfModelRenderer", () => {
  beforeEach(() => {
    runtime.paths.length = 0;
    runtime.limits.length = 0;
    runtime.renderArgs.length = 0;
    runtime.failure = undefined;
    runtime.retired = false;
  });

  it("forwards the deployment paths and the render bound, and nothing else", () => {
    new TypstPdfModelRenderer(paths, RENDER_BOUND_MS);
    expect(runtime.paths).toStrictEqual([paths]);
    expect(runtime.limits).toStrictEqual([{ executionMs: RENDER_BOUND_MS }]);
  });

  it("refuses a relative deployment path at construction", () => {
    const refusal = (() => {
      try {
        new TypstPdfModelRenderer({ ...paths, script: "render.mjs" }, RENDER_BOUND_MS);
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(refusal).toBeInstanceOf(PdfProcessError);
    expect((refusal as PdfProcessError).code).toBe("pdf_render_failed");
  });

  it.each([0, 60_001])("refuses the out-of-range bound %i at construction", (executionMs) => {
    // The fixture paths are absolute, so the bound is the only thing that can be refused here; the
    // code pins the fixed refusal instead of accepting any PdfProcessError.
    const refusal = (() => {
      try {
        new TypstPdfModelRenderer(paths, executionMs);
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(refusal).toBeInstanceOf(PdfProcessError);
    expect((refusal as PdfProcessError).code).toBe("pdf_render_failed");
    // The refusal is the runtime's own bound check, not a second one in the adapter.
    expect(runtime.limits).toStrictEqual([]);
  });

  it("passes no logo preparation when the caller omits it", async () => {
    await new TypstPdfModelRenderer(paths, RENDER_BOUND_MS).render(model);
    expect(runtime.renderArgs).toHaveLength(1);
    expect(runtime.renderArgs[0]?.[0]).toBe(model);
    expect(runtime.renderArgs[0]?.[1]).toBeUndefined();
  });

  it("forwards an optional logo preparation callback to the shared runtime", async () => {
    const prepareLogo = vi.fn(async () => null);
    await new TypstPdfModelRenderer(paths, RENDER_BOUND_MS).render(model, prepareLogo);
    expect(runtime.renderArgs).toHaveLength(1);
    expect(runtime.renderArgs[0]?.[0]).toBe(model);
    expect(runtime.renderArgs[0]?.[1]).toBe(prepareLogo);
  });

  it("returns the runtime bytes unchanged", async () => {
    const renderer = new TypstPdfModelRenderer(paths, RENDER_BOUND_MS);
    await expect(renderer.render(model)).resolves.toBe(runtime.bytes);
  });

  it("translates a poisoned instance into the renderer cause", async () => {
    const original = new PdfCleanupError();
    runtime.failure = original;
    const refusal = await refusalOf(new TypstPdfModelRenderer(paths, RENDER_BOUND_MS));
    expect(refusal).toBeInstanceOf(PdfCauseError);
    expect((refusal as PdfCauseError).pdfCause).toBe("pdf_renderer_unavailable");
    expect((refusal as PdfCauseError).cause).toBe(original);
  });

  it("reports live retirement separately from the translated size failure", async () => {
    const renderer = new TypstPdfModelRenderer(paths, RENDER_BOUND_MS);
    expect(renderer.retired).toBe(false);
    runtime.failure = new PdfProcessError("pdf_size_limit", 21);
    runtime.retired = true;
    await expect(renderer.render(model)).rejects.toMatchObject({ pdfCause: "pdf_size_limit" });
    expect(renderer.retired).toBe(true);
  });

  it("translates a busy renderer into the busy cause", async () => {
    runtime.failure = new PdfProcessError("pdf_busy");
    const refusal = await refusalOf(new TypstPdfModelRenderer(paths, RENDER_BOUND_MS));
    expect((refusal as PdfCauseError).pdfCause).toBe("pdf_busy");
  });

  it("lets an unknown error through by identity, for the failure classifier to read", async () => {
    const unknown = new Error("synthetic-unknown");
    runtime.failure = unknown;
    const refusal = await refusalOf(new TypstPdfModelRenderer(paths, RENDER_BOUND_MS));
    expect(refusal).toBe(unknown);
  });
});

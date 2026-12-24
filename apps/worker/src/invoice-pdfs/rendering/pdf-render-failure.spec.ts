import { describe, expect, it } from "vitest";

import { PdfCleanupError, PdfProcessError } from "@eyadex/invoice-pdf/runtime";

import { PdfCauseError } from "../domain/pdf-artifact.ts";
import { pdfRenderFailure } from "./pdf-render-failure.ts";

/** What the translator threw, or `undefined` when it returned — which would be a defect. */
const refusalOf = (error: unknown): unknown => {
  try {
    pdfRenderFailure(error);
  } catch (thrown) {
    return thrown;
  }
  return undefined;
};

const translated = (error: unknown, cause: string): void => {
  const refusal = refusalOf(error);
  expect(refusal).toBeInstanceOf(PdfCauseError);
  const classified = refusal as PdfCauseError;
  expect(classified.pdfCause).toBe(cause);
  // The fixed error names its cause and nothing else: no document text, path or native text.
  expect(classified.message).toBe(cause);
  expect(classified.cause).toBe(error);
};

describe("pdfRenderFailure", () => {
  it("maps a busy renderer to the retryable busy cause", () => {
    translated(new PdfProcessError("pdf_busy"), "pdf_busy");
  });

  it("maps an oversize document to the terminal size cause", () => {
    translated(new PdfProcessError("pdf_size_limit"), "pdf_size_limit");
  });

  it("maps an ordinary failed render to the render cause", () => {
    translated(new PdfProcessError("pdf_render_failed", 1), "pdf_render_failed");
  });

  it("maps a poisoned instance to the renderer cause, not to the process code it carries", () => {
    translated(new PdfCleanupError(), "pdf_renderer_unavailable");
  });

  it("maps the model builder's refusal to the terminal invalid-model cause", () => {
    translated(new Error("pdf_model_invalid"), "pdf_invalid_model");
  });

  it("rethrows a configuration failure unchanged", () => {
    const configuration = new Error("Invalid worker configuration: INVOICE_PDF_RENDER_PATHS");
    configuration.name = "ConfigurationError";
    expect(refusalOf(configuration)).toBe(configuration);
  });

  it("rethrows an unknown error unchanged", () => {
    const unknown = new Error("synthetic-native-failure");
    expect(refusalOf(unknown)).toBe(unknown);
  });

  it("rethrows a value that is not an error unchanged", () => {
    expect(refusalOf("synthetic-non-error")).toBe("synthetic-non-error");
  });

  it("keeps a path, document text and native text off the translated error itself", () => {
    // A polluted process error is the case that would leak: its message is the one place a
    // translator could copy document bytes, a path or child stderr into a fixed error.
    const original = Object.assign(new PdfProcessError("pdf_render_failed", 1), {
      message: "leaked /pdf-root %PDF-1.7 synthetic patient text",
      path: "/synthetic/private/root",
      stderr: "synthetic child stderr",
      document: "%PDF-1.7 synthetic patient text",
    });
    const classified = refusalOf(original) as PdfCauseError;
    // The detail survives only behind `cause`; the classified error carries its own two fields.
    expect(Object.keys(classified).sort()).toEqual(["name", "pdfCause"]);
    expect(classified.pdfCause).toBe("pdf_render_failed");
    expect(classified.cause).toBe(original);
    const own = `${classified.message} ${classified.stack ?? ""}`;
    for (const leaked of [
      "/pdf-root",
      "%PDF-1.7",
      "synthetic patient text",
      "synthetic child stderr",
    ]) {
      expect(own).not.toContain(leaked);
    }
  });
});

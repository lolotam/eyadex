import { isAbsolute } from "node:path";
import type { InvoicePdfModel } from "../index.ts";
import { MemoryPdfProcess, PdfCleanupError, PdfProcessError } from "./pdf-process.ts";
import type { PdfProcessLimits } from "./pdf-process.ts";
import { assertPdfDumpPolicy } from "./pdf-dump-policy.ts";
import type { PreparedPdfLogo, PreparePdfLogo, TypstPdfRuntimePaths } from "./typst-pdf-types.ts";

/** ينسق طباعة النموذج داخل حدود التشغيل الثابتة. */
export class TypstInvoicePdfRenderer {
  private readonly process: MemoryPdfProcess;

  /** يظل التوقف نهائيًا حتى لو اكتمل مستند آخر بنجاح. */
  get retired(): boolean {
    return this.process.retired;
  }

  /** يقبل مسارات نشر موثوقة ومطلقة فقط، مع حدود تشغيل اختيارية تحت السقف. */
  constructor(
    private readonly paths: TypstPdfRuntimePaths,
    limits: Partial<PdfProcessLimits> = {},
  ) {
    if (Object.values(paths).some((path) => !isAbsolute(path))) {
      throw new PdfProcessError("pdf_render_failed");
    }
    this.process = new MemoryPdfProcess(limits);
  }

  /** يحضر الشعار والنموذج بعد حجز السعة وينقل التنظيف للعملية. */
  async render(model: InvoicePdfModel, prepareLogo?: PreparePdfLogo): Promise<Uint8Array> {
    // Linux process-group cleanup is required for the complete native pipeline.
    if (process.platform !== "linux") throw new PdfProcessError("pdf_render_failed");
    assertPdfDumpPolicy();
    try {
      return await this.process.runPrepared(async () => {
        const logo: PreparedPdfLogo | null | undefined = await prepareLogo?.();
        try {
          // #195: both values become arguments of the child process, where a NUL byte ends or splits
          // a path, so a relative root, a multi-segment name or a NUL byte in either is refused
          // here, inside the same try, so the logo is disposed exactly once and never twice.
          if (logo) assertUsableLogo(logo);
          return {
            binary: process.execPath,
            args: [
              this.paths.script,
              JSON.stringify({
                typst: this.paths.typst,
                qpdf: this.paths.qpdf,
                fonts: this.paths.fonts,
                root: this.paths.root,
                executionMs: this.process.limits.executionMs,
                outputBytes: this.process.limits.outputBytes,
                ...(logo ? { root: logo.root, logoFile: logo.name } : {}),
              }),
            ],
            input: Buffer.from(JSON.stringify(model)),
            ...(logo ? { dispose: logo.dispose } : {}),
          };
        } catch (error) {
          try {
            await logo?.dispose();
          } catch {
            // Cleanup that cannot be confirmed must retire the renderer.
            throw new PdfCleanupError();
          }
          throw error;
        }
      });
    } catch (error) {
      // The child names its own oversize document with a sentinel exit code;
      // every other refusal keeps the code the process chose.
      if (
        error instanceof PdfProcessError &&
        error.code === "pdf_render_failed" &&
        error.exitCode === 21
      ) {
        throw new PdfProcessError("pdf_size_limit", 21);
      }
      throw error;
    }
  }
}

/** One path segment only: no separator and not empty; the two special directory names are refused below. */
const SINGLE_SEGMENT = /^[^/\\]+$/;

/** A logo the child may open: an absolute private root and a single-segment name, both free of NUL bytes. */
function assertUsableLogo(logo: PreparedPdfLogo): void {
  const usable =
    typeof logo.root === "string" &&
    isAbsolute(logo.root) &&
    typeof logo.name === "string" &&
    SINGLE_SEGMENT.test(logo.name) &&
    logo.name !== "." &&
    logo.name !== ".." &&
    !logo.root.includes("\u0000") &&
    !logo.name.includes("\u0000");
  if (!usable) throw new PdfProcessError("pdf_render_failed");
}

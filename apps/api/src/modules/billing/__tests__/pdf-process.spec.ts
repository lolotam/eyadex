import { expect, it } from "vitest";
import * as runtime from "@eyadex/invoice-pdf/runtime";
import { MemoryPdfProcess, PdfCleanupError, PdfProcessError } from "../rendering/pdf-process.ts";
import { pdfProcessGroupGone } from "../rendering/pdf-process-group.ts";
import { assertPdfDumpPolicy, pdfDumpPolicyAllows } from "../rendering/pdf-dump-policy.ts";

// The behavioural suite lives with the package that owns the runtime
// (packages/invoice-pdf/src/__tests__/pdf-process.spec.ts). What stays here is the compatibility
// facade: an extraction that returns two module instances would break `instanceof` and silently
// downgrade a cleanup failure to a plain render failure.
it("shares runtime exports and error identity through every API facade", () => {
  expect(MemoryPdfProcess).toBe(runtime.MemoryPdfProcess);
  expect(PdfProcessError).toBe(runtime.PdfProcessError);
  expect(PdfCleanupError).toBe(runtime.PdfCleanupError);
  expect(new PdfCleanupError()).toBeInstanceOf(runtime.PdfProcessError);
  expect(pdfProcessGroupGone).toBe(runtime.pdfProcessGroupGone);
  expect(pdfDumpPolicyAllows).toBe(runtime.pdfDumpPolicyAllows);
  expect(assertPdfDumpPolicy).toBe(runtime.assertPdfDumpPolicy);
});

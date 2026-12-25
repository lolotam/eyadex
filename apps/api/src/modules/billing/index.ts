// The only file other modules may import (CLAUDE.architecture.md §2.1).
export { BillingModule } from "./billing.module.ts";
export type { ReportExportRuntime } from "./report-export-providers.ts";
// The logo upload's image body parser, registered in app.ts before Nest adds its routes (spec §3.3).
export { registerLogoUploads } from "./http/logo-upload.ts";
// The HEAD refusal of the invoice PDF status and download routes, registered in app.ts beside the logo
// parser (ADR-0044 §10).
export { registerInvoicePdfStatusHeadRefusal } from "./http/invoice-pdf-status-head.ts";
// What enables the private download of this app instance with a trusted renderer revision and an
// encrypted-object store. A test may set it alone; production sets it through `composeInvoicePdfs`
// (apps/api/src/app-invoice-pdfs.ts), together with the status and request routes or not at all.
export type { InvoicePdfDownloadRuntime } from "./ports/invoice-pdf-download.ts";
// The server PDF renderer port: tests bind a fake through AppDependencies until plan Task 8g lands one.
export type { InvoicePdfRenderer } from "./ports/invoice-pdf.ts";
export type { InvoicePdfModelRenderer } from "./ports/invoice-pdf-model.ts";
export type { ReceiptPdfRenderer } from "./ports/receipt-pdf.ts";

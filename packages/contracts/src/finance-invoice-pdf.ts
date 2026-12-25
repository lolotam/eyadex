import { z } from "zod";

/**
 * What the server answers about the current invoice PDF of an invoice (ADR-0044 §1): one word and
 * nothing else, so an answer carries no job, timing or storage fact.
 */
export const INVOICE_PDF_STATUSES = [
  "pending",
  "ready",
  "request_required",
  "failed",
  "cancelled",
] as const;

/** The body of `GET /v1/invoices/:id/pdf/status`: exactly `{ status }`; any other key is rejected. */
export const invoicePdfStatusSchema = z.object({ status: z.enum(INVOICE_PDF_STATUSES) }).strict();

export type InvoicePdfStatus = {
  readonly status: (typeof INVOICE_PDF_STATUSES)[number];
};

/**
 * The body of `POST /v1/invoices/:id/pdf`: exactly an empty object. It is frozen beside the status so
 * the contract changes once; the route itself ships in a later pull request.
 */
export const invoicePdfEmptySchema = z.object({}).strict();

/**
 * The answer of `POST /v1/invoices/:id/pdf`: the same strict status object, so a request, a replay and
 * a poll all speak one shape (ADR-0044 §5).
 */
export const requestInvoicePdfResponseSchema = invoicePdfStatusSchema;

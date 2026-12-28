import type {
  CreateInvoiceRequest,
  FinanceSettings,
  Invoice,
  InvoiceDraft,
  InvoiceListQuery,
  InvoicePrefixItem,
  PlatformClinicFinance,
  PaymentMethodsRequest,
  PlatformClinicFinanceRequest,
  PriceList,
  SendInvoiceRequest,
  SendInvoiceResponse,
  ServicePrice,
  UpdateInvoiceRequest,
  invoiceListItemSchema,
  platformFinanceTotalsSchema,
} from "@eyadex/contracts/finance";
import type { Persona } from "@eyadex/contracts/session";
import type { z } from "zod";
import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";

export type InvoiceListItem = z.infer<typeof invoiceListItemSchema>;
export type InvoiceList = { items: InvoiceListItem[]; nextCursor: string | null; total: number };
export type PlatformFinanceTotals = z.infer<typeof platformFinanceTotalsSchema>;
export type ProviderPriceItem = { memberId: string; priceMinor: string };

/**
 * Finance F1 (docs/specs/finance-design.md §3): prices, the clinic's finance details, invoice
 * prefixes and invoices. Every clinic call is refused with module_disabled while finance is off.
 * Amounts are minor-unit strings, never numbers.
 *
 * The three invoice PDF calls take an optional `signal`: an aborted call rejects with the signal's
 * reason, never an `ApiError`, and leaves no audit row behind.
 */
export interface FinanceApi {
  prices(persona: Persona): Promise<PriceList>;
  setServicePrice(
    persona: Persona,
    serviceId: string,
    priceMinor: string | null,
  ): Promise<ServicePrice>;
  setProviderPrices(
    persona: Persona,
    serviceId: string,
    items: ProviderPriceItem[],
  ): Promise<ServicePrice>;
  settings(persona: Persona): Promise<FinanceSettings>;
  updateSettings(persona: Persona, commercialRegNo: string | null): Promise<FinanceSettings>;
  /** Null when the clinic has no logo yet. */
  logo(persona: Persona): Promise<Blob | null>;
  /** PNG or JPEG of at most 1 MB, sent as the raw body; anything else is `validation`. */
  uploadLogo(persona: Persona, file: Blob): Promise<FinanceSettings>;
  /** F2: replaces all four method switches; needs `update:clinic_settings:clinic`. */
  setPaymentMethods(
    persona: Persona,
    paymentMethods: PaymentMethodsRequest["paymentMethods"],
  ): Promise<PaymentMethodsRequest>;
  prefixes(persona: Persona): Promise<InvoicePrefixItem[]>;
  setPrefix(persona: Persona, branchId: string, invoicePrefix: string): Promise<InvoicePrefixItem>;
  listInvoices(persona: Persona, query: Partial<InvoiceListQuery>): Promise<InvoiceList>;
  getInvoice(persona: Persona, invoiceId: string): Promise<Invoice>;
  draft(persona: Persona, source: "appointment" | "visit", id: string): Promise<InvoiceDraft>;
  /** A retry with the same key replays the first invoice; a changed request is a conflict. */
  issue(persona: Persona, input: CreateInvoiceRequest, idempotencyKey: string): Promise<Invoice>;
  /** `If-Match: version`; a stale version is `version_conflict`. */
  edit(
    persona: Persona,
    invoiceId: string,
    version: number,
    input: UpdateInvoiceRequest,
  ): Promise<Invoice>;
  /**
   * `expectedPaidMinor` is the paid amount the user confirmed on screen: the API refuses the void when
   * the invoice was paid more since that read, so the money never turns into the patient's credit
   * unseen (issue #113). It is optional, so a client that sends no amount keeps working.
   */
  voidInvoice(
    persona: Persona,
    invoiceId: string,
    version: number,
    reason: string,
    expectedPaidMinor?: string,
  ): Promise<Invoice>;
  /**
   * Asks for the current invoice PDF (ADR-0044 §5) and answers the present status of the work. A retried
   * call with the same key replays that status and never starts a second job; a deliberate new request
   * uses a fresh key. No audit row is written. While the pipeline is off the call is refused with
   * `isPdfUnavailable`, as every PDF route is.
   */
  requestInvoicePdf(
    persona: Persona,
    invoiceId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<InvoicePdfStatus>;
  /**
   * One word about the current file: `pending`, `ready`, `request_required`, `failed` or `cancelled`. A
   * hint, not proof that the file can be opened: the download decides again. It carries no key.
   */
  invoicePdfStatus(
    persona: Persona,
    invoiceId: string,
    signal?: AbortSignal,
  ): Promise<InvoicePdfStatus>;
  /**
   * The invoice PDF (`application/pdf`, at most 5 MiB); the browser prints it. One `invoice.pdf_opened`
   * row is written, and only with delivered bytes. `pdf_pending` and `pdf_request_required` answer a
   * call made while there is no current file to open.
   */
  pdf(persona: Persona, invoiceId: string, signal?: AbortSignal): Promise<Blob>;
  send(
    persona: Persona,
    invoiceId: string,
    input: SendInvoiceRequest,
  ): Promise<SendInvoiceResponse>;
  /** Platform only: a clinic's currency and tax rate, and its monthly totals (never an invoice row). */
  platformFinance(persona: Persona, clinicId: string): Promise<PlatformClinicFinance>;
  updatePlatformFinance(
    persona: Persona,
    clinicId: string,
    input: PlatformClinicFinanceRequest,
  ): Promise<PlatformClinicFinance>;
  platformTotals(persona: Persona, clinicId: string): Promise<PlatformFinanceTotals>;
}

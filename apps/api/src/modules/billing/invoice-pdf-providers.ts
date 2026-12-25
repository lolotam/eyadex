import type { Provider } from "@nestjs/common";
import type { Database } from "@eyadex/db";
import { systemUuidV7 } from "@eyadex/ids";
import type { Logger } from "@eyadex/observability";

import type { BlobStore } from "../../shared/blob/blob-store.ts";
import { DATABASE } from "../../shared/database.provider.ts";
// identity/index.ts exports the shared limiter's token (CLAUDE.architecture.md §2.2).
import { AUTH_RATE_LIMIT, type AuthRateLimit } from "../identity/index.ts";
import { CLOCK, type Clock } from "../tenancy/index.ts";
import { ClinicInvoicePdfRateLimit } from "./persistence/clinic-invoice-pdf-rate-limit.ts";
import { PgInvoicePdfState } from "./persistence/pg-invoice-pdf-state.ts";
import type { BillingPatientReader } from "./ports/billing-patients.ts";
import type { InvoicePdfHeaderReader, InvoicePdfModelRenderer } from "./ports/invoice-pdf-model.ts";
import type { InvoicePdfAccessReader } from "./ports/invoice-pdf-access.ts";
import type { InvoicePdfDownloadRuntime } from "./ports/invoice-pdf-download.ts";
import type { InvoicePdfRenderer } from "./ports/invoice-pdf.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "./ports/pdf-display-revisions.ts";
import { invoicePdfRequestLimitRules } from "./domain/invoice-pdf-rate-limit.ts";
import { invoicePdfDownloadProviders } from "./invoice-pdf-download-providers.ts";
import {
  INVOICE_PDF_RATE_LIMIT,
  INVOICE_PDFS,
  INVOICE_PDF_REQUEST,
  INVOICE_PDF_REQUEST_RATE_LIMIT,
  INVOICE_PDF_STATUS,
  PUBLIC_INVOICE_LINKS,
} from "./ports/tokens.ts";
import {
  InvoicePdfStatusReads,
  UnavailableInvoicePdfStatus,
} from "./queries/invoice-pdf-status.ts";
import { InvoicePdfDocument } from "./rendering/invoice-pdf-document.ts";
import { UnavailableInvoicePdf } from "./rendering/unavailable-invoice-pdf.ts";
import { InvoicePdfs } from "./use-cases/invoice-pdf/invoice-pdf.ts";
import { InvoicePdfAccess } from "./use-cases/invoice-pdf-access.ts";
import {
  SubmitInvoicePdf,
  UnavailableInvoicePdfRequest,
} from "./use-cases/submit-invoice-pdf/submit-invoice-pdf.ts";
import { PublicInvoiceLinks } from "./use-cases/public-link/public-link.ts";

const PDF_RENDERER = Symbol("billing.InvoicePdfRenderer");

/** Every adapter the invoice PDF providers need, constructed by billing.module.ts at the module boundary. */
export interface InvoicePdfAdapters {
  readonly blobs: BlobStore;
  readonly patients: BillingPatientReader;
  readonly access: InvoicePdfAccessReader;
  readonly header: InvoicePdfHeaderReader;
  readonly patientRevision: PdfPatientRevision;
  readonly headerRevisions: PdfHeaderRevisions;
}

/**
 * The status route's providers. Absent, the route is off: it checks ordinary invoice visibility on
 * columns that exist before the ledger and answers the `pdf_unavailable` marker. Present, it reads the
 * real adapters, and only then is the limiter bound (ADR-0044 §2).
 */
function invoicePdfStatusProviders(
  adapters: InvoicePdfAdapters,
  status: { readonly rendererRevision: string } | undefined,
): Provider[] {
  if (status === undefined) {
    return [
      {
        provide: INVOICE_PDF_STATUS,
        inject: [DATABASE, CLOCK],
        useFactory: (db: Database, clock: Clock) =>
          new UnavailableInvoicePdfStatus({
            db,
            access: new InvoicePdfAccess({
              access: adapters.access,
              patients: adapters.patients,
              clock,
            }),
          }),
      },
    ];
  }
  return [
    {
      provide: INVOICE_PDF_STATUS,
      inject: [DATABASE, CLOCK],
      useFactory: (db: Database, clock: Clock) =>
        new InvoicePdfStatusReads({
          db,
          access: adapters.access,
          patients: adapters.patients,
          patientRevision: adapters.patientRevision,
          headerRevisions: adapters.headerRevisions,
          state: new PgInvoicePdfState(),
          rendererRevision: status.rendererRevision,
          clock,
        }),
    },
    {
      provide: INVOICE_PDF_RATE_LIMIT,
      inject: [AUTH_RATE_LIMIT],
      useFactory: (rateLimit: AuthRateLimit) => new ClinicInvoicePdfRateLimit(rateLimit.limiter),
    },
  ];
}

/**
 * The request route's providers (ADR-0044 §5). Absent, the route is off: it checks ordinary invoice
 * visibility on columns that exist before the ledger and answers the `pdf_unavailable` marker. Present,
 * it binds the submission with the real adapters, and only then is its limiter bound.
 */
function invoicePdfRequestProviders(
  adapters: InvoicePdfAdapters,
  request: { readonly rendererRevision: string } | undefined,
): Provider[] {
  if (request === undefined) {
    return [
      {
        provide: INVOICE_PDF_REQUEST,
        inject: [DATABASE, CLOCK],
        useFactory: (db: Database, clock: Clock) =>
          new UnavailableInvoicePdfRequest({
            db,
            access: new InvoicePdfAccess({
              access: adapters.access,
              patients: adapters.patients,
              clock,
            }),
          }),
      },
    ];
  }
  return [
    {
      provide: INVOICE_PDF_REQUEST,
      inject: [DATABASE, CLOCK],
      useFactory: (db: Database, clock: Clock) =>
        new SubmitInvoicePdf({
          db,
          clock,
          rendererRevision: request.rendererRevision,
          access: adapters.access,
          patients: adapters.patients,
          patientRevision: adapters.patientRevision,
          headerRevisions: adapters.headerRevisions,
          state: new PgInvoicePdfState(),
          ids: systemUuidV7(),
        }),
    },
    {
      provide: INVOICE_PDF_REQUEST_RATE_LIMIT,
      inject: [AUTH_RATE_LIMIT],
      useFactory: (rateLimit: AuthRateLimit) =>
        new ClinicInvoicePdfRateLimit(rateLimit.limiter, invoicePdfRequestLimitRules),
    },
  ];
}

/**
 * The invoice PDF providers of the billing module: one renderer for the invoice page and the patient's
 * link (spec §3.3), the status and request routes, each off unless a trusted renderer revision is
 * supplied, and the private download (ADR-0044 §5), off unless its runtime is supplied.
 *
 * @param adapters the adapters billing.module.ts constructed for these providers
 * @param runtime what a test may inject alone (a renderer, a model renderer, one enabled route) and what
 *   production supplies together for the status, request and download routes (`composeInvoicePdfs`)
 * @param logger the app's safe logger, for the download's one fixed cleanup alert
 * @returns the Nest providers
 */
export function invoicePdfProviders(
  adapters: InvoicePdfAdapters,
  runtime: {
    readonly invoicePdf?: InvoicePdfRenderer | undefined;
    readonly modelPdf?: InvoicePdfModelRenderer | undefined;
    readonly status?: { readonly rendererRevision: string } | undefined;
    readonly request?: { readonly rendererRevision: string } | undefined;
    readonly download?: InvoicePdfDownloadRuntime | undefined;
  },
  logger: Pick<Logger, "error">,
): Provider[] {
  return [
    {
      provide: PDF_RENDERER,
      inject: [DATABASE],
      useFactory: (db: Database) =>
        runtime.invoicePdf ??
        (runtime.modelPdf
          ? new InvoicePdfDocument({
              db,
              patients: adapters.patients,
              blobs: adapters.blobs,
              header: adapters.header,
              renderer: runtime.modelPdf,
            })
          : new UnavailableInvoicePdf()),
    },
    {
      provide: INVOICE_PDFS,
      inject: [DATABASE, CLOCK, PDF_RENDERER],
      useFactory: (db: Database, clock: Clock, pdf: InvoicePdfRenderer) =>
        new InvoicePdfs({
          db,
          clock,
          ids: systemUuidV7(),
          patients: adapters.patients,
          pdf,
          access: adapters.access,
        }),
    },
    {
      provide: PUBLIC_INVOICE_LINKS,
      inject: [DATABASE, CLOCK, PDF_RENDERER],
      useFactory: (db: Database, clock: Clock, pdf: InvoicePdfRenderer) =>
        new PublicInvoiceLinks({
          db,
          clock,
          ids: systemUuidV7(),
          pdf,
        }),
    },
    ...invoicePdfStatusProviders(adapters, runtime.status),
    ...invoicePdfRequestProviders(adapters, runtime.request),
    // Absent, this is empty: the download, its limiter and its cipher injection are not bound at all.
    ...invoicePdfDownloadProviders(adapters, runtime.download, logger),
  ];
}

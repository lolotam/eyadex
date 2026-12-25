import type { Provider } from "@nestjs/common";
import type { Database } from "@eyadex/db";
import { systemUuidV7 } from "@eyadex/ids";
import type { Logger } from "@eyadex/observability";
import type { FieldCipher } from "@eyadex/secrets";

import { DATABASE } from "../../shared/database.provider.ts";
// The cipher is injected here, in the one enabled provider, and nowhere else on this path.
import { FIELD_CIPHER } from "../../shared/field-encryption.module.ts";
// identity/index.ts exports the shared limiter's token (CLAUDE.architecture.md §2.2).
import { AUTH_RATE_LIMIT, type AuthRateLimit } from "../identity/index.ts";
import { CLOCK, type Clock } from "../tenancy/index.ts";
import { invoicePdfDownloadLimitRules } from "./domain/invoice-pdf-rate-limit.ts";
import type { InvoicePdfAdapters } from "./invoice-pdf-providers.ts";
import { ClinicInvoicePdfRateLimit } from "./persistence/clinic-invoice-pdf-rate-limit.ts";
import { PgInvoicePdfState } from "./persistence/pg-invoice-pdf-state.ts";
import type { InvoicePdfDownloadRuntime } from "./ports/invoice-pdf-download.ts";
import { INVOICE_PDF_DOWNLOAD, INVOICE_PDF_DOWNLOAD_RATE_LIMIT } from "./ports/tokens.ts";
import { DownloadInvoicePdf } from "./use-cases/download-invoice-pdf/download-invoice-pdf.ts";
import { InvoicePdfReads } from "./use-cases/download-invoice-pdf/invoice-pdf-reads.ts";

/**
 * The private download's providers (ADR-0044 §5). Absent, nothing is bound: neither the download nor
 * its limiter has a provider, and the cipher is not injected on this path, so `GET /v1/invoices/:id/pdf`
 * stays on the legacy render. Present, the two are bound together — the use case never runs uncounted,
 * and the limiter never counts a route that is off — and the reader reports a failed spool cleanup
 * through the app's sanitising logger, once, by a fixed callback.
 *
 * @param adapters the adapters billing.module.ts constructed for the invoice PDF providers
 * @param runtime the trusted renderer revision and the encrypted-object store, from a test or from
 *   `composeInvoicePdfs` in production
 * @param logger the app's safe logger, the only place the fixed cleanup alert is written
 * @returns the Nest providers, or none while the download is off
 */
export function invoicePdfDownloadProviders(
  adapters: InvoicePdfAdapters,
  runtime: InvoicePdfDownloadRuntime | undefined,
  logger: Pick<Logger, "error">,
): Provider[] {
  if (runtime === undefined) return [];
  return [
    {
      provide: INVOICE_PDF_DOWNLOAD,
      inject: [DATABASE, CLOCK, FIELD_CIPHER],
      useFactory: (db: Database, clock: Clock, cipher: FieldCipher) =>
        new DownloadInvoicePdf({
          db,
          access: adapters.access,
          patients: adapters.patients,
          patientRevision: adapters.patientRevision,
          headerRevisions: adapters.headerRevisions,
          state: new PgInvoicePdfState(),
          runtime,
          clock: runtime.clock ?? clock,
          ids: runtime.ids ?? systemUuidV7(),
          cipher,
          reads: new InvoicePdfReads({
            // The catalogued event and nothing else: no path, no key, no identifier.
            onCleanupFailure: () => logger.error("invoice pdf reader cleanup failed"),
          }),
        }),
    },
    {
      provide: INVOICE_PDF_DOWNLOAD_RATE_LIMIT,
      inject: [AUTH_RATE_LIMIT],
      useFactory: (rateLimit: AuthRateLimit) =>
        new ClinicInvoicePdfRateLimit(rateLimit.limiter, invoicePdfDownloadLimitRules),
    },
  ];
}

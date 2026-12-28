import { Controller, Get, Inject, Optional, Param, Req, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";

// The one identity import a module may make: guards and request types (CLAUDE.architecture.md §2.2).
import { Require, RequiresFeature, type ClinicRequest } from "../../identity/index.ts";
import { ApiError } from "../../../shared/errors.ts";
import type { InvoicePdfDownload } from "../ports/invoice-pdf-download.ts";
import type { InvoicePdfRateLimit } from "../ports/invoice-pdf-rate-limit.ts";
import {
  INVOICE_PDF_DOWNLOAD,
  INVOICE_PDF_DOWNLOAD_RATE_LIMIT,
  INVOICE_PDFS,
} from "../ports/tokens.ts";
import type { InvoicePdfs } from "../use-cases/invoice-pdf/invoice-pdf.ts";
import { actorOf, idOf } from "./billing-request.ts";
import {
  holdReadUntilSent,
  refuseDownloadInputs,
  sendPdfHeaders,
  watchDisconnect,
} from "./invoice-pdf-response.ts";

// Spec §3.3: the invoice page's «PDF / طباعة». view:invoices:own admits every scope; the use case narrows.
@Controller("invoices")
export class InvoicePdfController {
  constructor(
    @Inject(INVOICE_PDFS) private readonly pdfs: InvoicePdfs,
    // Bound only while the private download is enabled (ADR-0044 §5), and always as a pair: the use case
    // never runs uncounted, and the limiter never counts a route that is off.
    @Optional()
    @Inject(INVOICE_PDF_DOWNLOAD)
    private readonly downloads?: InvoicePdfDownload,
    @Optional()
    @Inject(INVOICE_PDF_DOWNLOAD_RATE_LIMIT)
    private readonly limiter?: InvoicePdfRateLimit,
  ) {
    if ((this.downloads === undefined) !== (this.limiter === undefined)) {
      throw new Error("invoice pdf download binding incomplete");
    }
  }

  @Get(":id/pdf")
  @Require("view:invoices:own")
  @RequiresFeature("finance")
  async open(
    @Req() request: ClinicRequest,
    @Param("id") id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer> {
    // Off: the legacy synchronous render, with its inputs, overrides, errors and response unchanged.
    if (this.downloads === undefined || this.limiter === undefined) {
      const { number, pdf } = await this.pdfs.open(actorOf(request), idOf(id));
      // Set only once the PDF exists: a refusal leaves as the JSON envelope, never under a PDF type.
      void sendPdfHeaders(reply, `inline; filename="${number}.pdf"`);
      return Buffer.from(pdf);
    }
    const invoiceId = idOf(id).toLowerCase();
    refuseDownloadInputs(request);
    const actor = actorOf(request);
    const stop = new AbortController();
    const forget = watchDisconnect(reply, () => stop.abort());
    try {
      // Charged once, before any business read (ADR-0044 §1).
      const wait = await this.limiter.charge({ clinicId: actor.clinicId, userId: actor.userId });
      if (wait !== null) {
        void reply.header("retry-after", String(wait));
        throw new ApiError("rate_limited");
      }
      const opened = await this.downloads.open(actor, invoiceId, stop.signal);
      // From here the slot is the response's: held until the bytes have left, or the connection closes.
      forget();
      holdReadUntilSent(reply, opened.release);
      void sendPdfHeaders(reply, opened.disposition);
      return opened.pdf;
    } catch (error) {
      forget();
      throw error;
    }
  }
}

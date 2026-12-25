import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Optional,
  Param,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import {
  invoicePdfEmptySchema,
  requestInvoicePdfResponseSchema,
} from "@eyadex/contracts/finance-invoice-pdf";
import type { FastifyReply, FastifyRequest } from "fastify";

import { ApiError } from "../../../shared/errors.ts";
// The one identity import a module may make: guards and request types (CLAUDE.architecture.md §2.2).
import { Require, RequiresFeature, type ClinicRequest } from "../../identity/index.ts";
import type { InvoicePdfRateLimit } from "../ports/invoice-pdf-rate-limit.ts";
import type { InvoicePdfRequest } from "../ports/invoice-pdf-request.ts";
import { INVOICE_PDF_REQUEST, INVOICE_PDF_REQUEST_RATE_LIMIT } from "../ports/tokens.ts";
import { actorOf, idOf, keyOf } from "./billing-request.ts";

const KEY_HEADER = "idempotency-key";

// Node joins duplicate header fields into one string, so the count is taken from the raw list: two
// fields, in any letter case and whether or not a proxy joined them, are never one key (ADR-0044 §4).
const keyFieldCount = (request: FastifyRequest): number => {
  const raw = request.raw.rawHeaders;
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() === KEY_HEADER) count += 1;
  }
  return count;
};

const hasQuery = (request: FastifyRequest): boolean => {
  const queryAt = request.url.indexOf("?");
  return queryAt !== -1 && request.url.slice(queryAt + 1) !== "";
};

/**
 * `POST /v1/invoices/:id/pdf`: one explicit request for the current invoice PDF (ADR-0044 §5). It
 * carries no job, storage or timing fact back, and answers 202 only while the work is pending.
 */
@Controller("invoices")
export class InvoicePdfRequestController {
  constructor(
    @Inject(INVOICE_PDF_REQUEST) private readonly submissions: InvoicePdfRequest,
    // Bound only while the route is enabled: a call made while off is never counted.
    @Optional()
    @Inject(INVOICE_PDF_REQUEST_RATE_LIMIT)
    private readonly limiter?: InvoicePdfRateLimit,
  ) {}

  @Post(":id/pdf")
  @HttpCode(200)
  @Require("view:invoices:own")
  @RequiresFeature("finance")
  async request(
    @Req() request: ClinicRequest,
    @Param("id") id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const invoiceId = idOf(id).toLowerCase();
    // Structural validation first, none of it echoing what was sent, and all of it before the limiter.
    if (hasQuery(request) || keyFieldCount(request) > 1) throw new ApiError("validation");
    const rawKey = request.headers[KEY_HEADER];
    const key = keyOf(typeof rawKey === "string" ? rawKey : undefined);
    if (!invoicePdfEmptySchema.safeParse(body).success) throw new ApiError("validation");
    const actor = actorOf(request);
    if (this.limiter !== undefined) {
      const wait = await this.limiter.charge({ clinicId: actor.clinicId, userId: actor.userId });
      if (wait !== null) {
        void reply.header("retry-after", String(wait));
        throw new ApiError("rate_limited");
      }
    }
    // A server result outside the contract is the server's fault: a sanitized 500, never a client 400.
    const result = requestInvoicePdfResponseSchema.safeParse(
      await this.submissions.submit(actor, invoiceId, key),
    );
    if (!result.success) throw new ApiError("unknown");
    if (result.data.status === "pending") void reply.code(202);
    return result.data;
  }
}

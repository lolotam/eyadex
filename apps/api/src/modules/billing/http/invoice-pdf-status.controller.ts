import { Controller, Get, Inject, Optional, Param, Req, Res } from "@nestjs/common";
import {
  invoicePdfStatusSchema,
  type InvoicePdfStatus,
} from "@eyadex/contracts/finance-invoice-pdf";
import type { FastifyReply, FastifyRequest } from "fastify";

import { ApiError } from "../../../shared/errors.ts";
// The one identity import a module may make: guards and request types (CLAUDE.architecture.md §2.2).
import { Require, RequiresFeature, type ClinicRequest } from "../../identity/index.ts";
import type { InvoicePdfRateLimit } from "../ports/invoice-pdf-rate-limit.ts";
import { INVOICE_PDF_RATE_LIMIT, INVOICE_PDF_STATUS } from "../ports/tokens.ts";
import type { InvoicePdfStatusReader } from "../queries/invoice-pdf-status.ts";
import { actorOf, idOf } from "./billing-request.ts";

// Fastify hands a GET no parsed body, so a body is recognised by what declares it, and is never read.
const declaresBody = (request: FastifyRequest): boolean => {
  const length = request.headers["content-length"];
  return (
    request.headers["transfer-encoding"] !== undefined ||
    (typeof length === "string" && Number(length) > 0)
  );
};

/**
 * The route accepts nothing but its path: no query key and no body. The answer names neither the key
 * nor the value, which can carry data a client put in the wrong place.
 */
const refuseInputs = (request: FastifyRequest): void => {
  const queryAt = request.url.indexOf("?");
  if (queryAt !== -1 && request.url.slice(queryAt + 1) !== "") throw new ApiError("validation");
  if (declaresBody(request)) throw new ApiError("validation");
};

/**
 * `GET /v1/invoices/:id/pdf/status`: one status word for a member who may view the invoice (ADR-0044).
 * Mounted on and off alike; the bound reader decides whether the pipeline is enabled.
 */
@Controller("invoices")
export class InvoicePdfStatusController {
  constructor(
    @Inject(INVOICE_PDF_STATUS) private readonly status: InvoicePdfStatusReader,
    // Bound only while the route is enabled: a call made while off is never counted.
    @Optional()
    @Inject(INVOICE_PDF_RATE_LIMIT)
    private readonly limiter?: InvoicePdfRateLimit,
  ) {}

  @Get(":id/pdf/status")
  @Require("view:invoices:own")
  @RequiresFeature("finance")
  async read(
    @Req() request: ClinicRequest,
    @Param("id") id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<InvoicePdfStatus> {
    const invoiceId = idOf(id).toLowerCase();
    refuseInputs(request);
    const actor = actorOf(request);
    if (this.limiter !== undefined) {
      const wait = await this.limiter.charge({ clinicId: actor.clinicId, userId: actor.userId });
      if (wait !== null) {
        void reply.header("retry-after", String(wait));
        throw new ApiError("rate_limited");
      }
    }
    // A server result outside the contract is the server's fault: a sanitized 500, never a client 400.
    const result = invoicePdfStatusSchema.safeParse(await this.status.status(actor, invoiceId));
    if (!result.success) throw new ApiError("unknown");
    return result.data;
  }
}

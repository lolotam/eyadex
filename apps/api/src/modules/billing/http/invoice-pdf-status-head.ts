import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** The status route as Fastify reports its pattern, under the global `/v1` prefix. */
const STATUS_ROUTE = "/v1/invoices/:id/pdf/status";

async function refuseHead(request: FastifyRequest, reply: FastifyReply) {
  if (request.method !== "HEAD" || request.routeOptions.url !== STATUS_ROUTE) return;
  // No payload at all: Fastify does not strip a body a hook sends for HEAD.
  await reply.code(404).send();
  return reply;
}

/**
 * Answers `HEAD` on the invoice PDF status route with 404 before any Nest guard: no session check,
 * no ledger read, no limiter and no audit (ADR-0044 §10). Fastify's `exposeHeadRoutes` would run the
 * `GET` handler and drop only its body, so the refusal is an `onRequest` hook. It is registered on
 * and off alike, and touches no other route.
 *
 * @param fastify the application's Fastify instance, before Nest registers its routes
 */
export function registerInvoicePdfStatusHeadRefusal(fastify: FastifyInstance): void {
  fastify.addHook("onRequest", refuseHead);
}

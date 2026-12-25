import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * The invoice PDF routes as Fastify reports their patterns, under the global `/v1` prefix: the status
 * hint and the private download, whose `GET` stays the legacy render while it is off.
 */
const REFUSED_ROUTES: ReadonlySet<string> = new Set([
  "/v1/invoices/:id/pdf/status",
  "/v1/invoices/:id/pdf",
]);

async function refuseHead(request: FastifyRequest, reply: FastifyReply) {
  const route = request.routeOptions.url;
  if (request.method !== "HEAD" || route === undefined || !REFUSED_ROUTES.has(route)) return;
  // No payload at all: Fastify does not strip a body a hook sends for HEAD.
  await reply.code(404).send();
  return reply;
}

/**
 * Answers `HEAD` on the invoice PDF routes with 404 before any Nest guard: no session check, no ledger
 * read, no limiter, no object and no audit (ADR-0044 §10). Fastify's `exposeHeadRoutes` would run the
 * `GET` handler and drop only its body, so the refusal is an `onRequest` hook. It is registered on and
 * off alike — a `HEAD` on the download answers 404 while the `GET` still renders synchronously — and
 * touches no other route.
 *
 * @param fastify the application's Fastify instance, before Nest registers its routes
 */
export function registerInvoicePdfStatusHeadRefusal(fastify: FastifyInstance): void {
  fastify.addHook("onRequest", refuseHead);
}

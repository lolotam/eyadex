import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * Answers a `HEAD` that found no route with 404 and no body, before any Nest guard (ADR-0045, #259).
 *
 * No `GET` route has a `HEAD` twin (`exposeHeadRoutes` is off on the adapter) and only the health route
 * declares a `HEAD`, so a `HEAD` on any other route arrives here unmatched. Fastify's not-found handler
 * would send a JSON body that a `HEAD` must not carry; the server drops it on a real socket, the test
 * client does not, so the empty answer is made here. No session check, no tenant statement and no handler
 * run.
 */
async function refuseHead(request: FastifyRequest, reply: FastifyReply) {
  // No payload at all: Fastify does not strip a body a hook sends for HEAD.
  if (request.method !== "HEAD" || request.routeOptions.url !== undefined) return;
  await reply.code(404).send();
  return reply;
}

/**
 * Registers the empty 404 for an unrouted `HEAD`.
 *
 * @param fastify the application's Fastify instance, before Nest registers its routes
 */
export function registerHeadNotFound(fastify: FastifyInstance): void {
  fastify.addHook("onRequest", refuseHead);
}

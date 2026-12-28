# ADR-0045: No `GET` route answers `HEAD`

Status: accepted for implementation and review. The change applies to every environment alike and
needs no setting.
Date: 2026-12-25
Related: ADR-0044 §10 (the refusal on the invoice PDF routes), PR #257 and issue #230 (the four
document routes), issue #259 (the nine other routes).

## Context

Fastify's `exposeHeadRoutes` defaults to `true`: every `GET` route gets a `HEAD` twin that runs the
same handler and drops only the body. The API never asked for those twins and never declared a `HEAD`
route. Their effect was found twice: on the four document routes (#230, closed by #257 with an
`onRequest` hook that refuses a list of patterns) and, in the review of that fix, on nine more routes
(#259):

| Route                                   | What a `HEAD` did                               |
| --------------------------------------- | ----------------------------------------------- |
| `GET /v1/attachments/:id`               | read the blob and wrote `attachment.downloaded` |
| `GET /v1/patients/:id/attachments`      | wrote `attachment.listed`                       |
| `GET /v1/patients/:id`                  | wrote `patient.opened`                          |
| `GET /v1/patients/:id/medical-profile`  | wrote `medical_profile.opened`                  |
| `GET /v1/patients/:id/visits`           | wrote `visit.previews_listed`                   |
| `GET /v1/visits/:id`                    | wrote `visit.opened`                            |
| `GET /v1/visits/:id/prescription/print` | wrote `visit.prescription_printed`              |
| `GET /v1/clinic/logo`                   | read the logo blob                              |
| `GET /v1/clinic/whatsapp/qr`            | called the Evolution API and wrote twice        |

The guards still ran on a twin, so nobody read data they may not read. The defect is the side effect:
an audit row that says a file was opened or a prescription printed while nothing was delivered, an
object read, an external call with two writes. The public invoice link answered 500, because
`PublicRateLimitGuard` keys its rules by method and has no `HEAD` row.

Nothing in this repository sends `HEAD` to the API. The three container health checks use `wget`,
which sends a `GET`: `/robots.txt` on the web server (`Dockerfile`), `/v1/health` on the API
(`apps/api/Dockerfile`) and `/health` on the worker (`apps/worker/Dockerfile`).
`docker/smoke-test.sh` calls `GET /api/v1/health`, and the web app sends no `HEAD`. One spec keeps
`HEAD /v1/health` at 200.

Two shorter forms were measured on 2026-12-25 with Nest 12.0.3 and Fastify 5.12.4 and did not serve:

- Nest gives no way to pass Fastify's per-route `exposeHeadRoute` to one route. `@RouteConfig` is
  metadata that nothing reads.
- `@Get()` and `@Head()` on one handler register the `HEAD` route only, and the `GET` route is gone.

## Decision

1. The adapter is built with `exposeHeadRoutes: false` (`apiAdapter` in `apps/api/src/app.ts`). No
   `GET` route has a twin.
2. The health route declares its own `HEAD` (`@Head()` on `HealthController`): 200 and no body, for a
   probe that sends `HEAD /v1/health`. It sends nothing, because Fastify drops a body only on a twin it
   made itself; on a declared route the server drops it, and the test client keeps it.
3. An unrouted `HEAD` is answered by `registerHeadNotFound`
   (`apps/api/src/shared/head-not-found.ts`): 404 with no body, before any Nest guard. Fastify's
   not-found handler would send a JSON body that a `HEAD` must not carry: Node drops it on a real
   socket, the test client does not.
4. The refusal list of #257 (`document-head-refusal.ts`) is removed: with no twin left, its four
   patterns can no longer match.
5. A route that must answer `HEAD` declares it with `@Head()` on its own handler, and its spec says
   why. The handler sends no body.

## Consequences

- Every `GET` route answers `HEAD` with an empty 404: the nine routes of #259, the four document
  routes, and every route added later. A new `GET` route with a side effect is safe by default.
- A `HEAD` on the public invoice link (`GET /v1/public/invoices/:token`) no longer reaches
  `PublicRateLimitGuard`, which has no `HEAD` rule for it and answered 500.
- An unrouted request of any other method keeps Fastify's not-found answer: the bilingual envelope
  (`errors.spec.ts`, `app.spec.ts`). The hook looks at `HEAD` only.
- `HEAD /v1/health` carries no `content-type` and no `content-length`; the twin sent both. The answer a
  probe reads is the status, which stays 200.
- A client that sends `HEAD` to an API route gets 404 from now on. None is known in this repository; a
  monitor outside it that does so on any route but health would see a change.
- `head-twins-routes.db.spec.ts` reads every line of the route table (`printRoutes`), whatever its
  shape, and allows `HEAD` on the health row only. A new route that must answer `HEAD` fails that
  spec until the list is a deliberate one.
- The two parts depend on each other. With the twins turned back on while the health route declares
  its `HEAD`, Fastify refuses to start the application (`Method 'HEAD' already declared for route
'/v1/health'`), because the `GET` route is registered first and its twin has taken the place. The
  switch cannot be flipped by accident; whoever turns it back on removes the declared route in the
  same change.
- ADR-0044 §10 is superseded by this decision.

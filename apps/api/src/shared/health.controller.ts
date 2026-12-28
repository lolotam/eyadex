import { Controller, Get, Head, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";

import { Public } from "../modules/identity/access/access-rules.ts";

/**
 * Process liveness — the only route this skeleton serves, and it touches no dependency, so nothing that
 * comes later (the database, Redis) can turn an outage into a restart loop.
 */
@Controller("health")
export class HealthController {
  @Get()
  @Public()
  health(): { status: "ok" } {
    return { status: "ok" };
  }

  // The one route that answers `HEAD` (ADR-0045): no `GET` route has a twin any more, and a probe that
  // sends `HEAD` reads 200 as before. Nothing is sent, because Fastify drops a body only on a twin it
  // made itself: on a declared route the body is left to the server to drop, and the test client keeps it.
  @Head()
  @Public()
  headHealth(@Res() reply: FastifyReply): void {
    reply.send();
  }
}

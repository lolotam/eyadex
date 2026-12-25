import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  APP,
  closeHarness,
  openHarness,
  type Harness,
} from "../modules/identity/auth/__tests__/auth-http-harness.ts";
import { redisDbUrl, statusGet } from "../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { FakeEvolution } from "../modules/notifications/__tests__/whatsapp-fake-evolution.ts";
import { MemoryBlobStore } from "../shared/blob/memory-blob-store.ts";

// Issue #259: Fastify registers a HEAD twin for every @Get route by default, running the same
// handler on HEAD. Switching exposeHeadRoutes off makes future @Get routes with side effects safe
// by default; only /v1/health still answers HEAD, through a route its controller declares.
const REDIS_URL = redisDbUrl(11);

interface RouteRow {
  readonly route: string;
  readonly methods: string[];
}

function parsePrintRoutes(output: string): { rows: RouteRow[]; unparsed: string[] } {
  const rows: RouteRow[] = [];
  const unparsed: string[] = [];
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    // Match every tree line regardless of prefix: Fastify prints catch-alls like `*` and
    // split radix suffixes like `dicines` or `-patients` without a leading `/`.
    const stripped = line.replace(/^[\s│├└─]+/, "");
    const match = /^(.+?)\s+\(([^)]+)\)\s*$/.exec(stripped);
    if (match === null) {
      unparsed.push(line);
      continue;
    }
    const route = match[1]!;
    const methods = match[2]!
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m !== "");
    rows.push({ route, methods });
  }
  return { rows, unparsed };
}

let redis: Redis;
let h: Harness;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await redis.flushdb();
  h = await openHarness({ REDIS_URL }, true, {
    evolutionApi: new FakeEvolution(),
    blobStore: new MemoryBlobStore(),
  });
});

afterAll(async () => {
  await closeHarness(h);
  if (redis) {
    await redis.flushdb();
    await redis.quit();
  }
});

describe("Fastify HEAD twin route table (issue #259)", () => {
  it("registers HEAD only for GET /v1/health so future @Get routes stay safe by default", () => {
    const tree = h.app.getHttpAdapter().getInstance().printRoutes({ commonPrefix: false });
    const { rows, unparsed } = parsePrintRoutes(tree);
    const getRows = rows.filter((row) => row.methods.includes("GET"));
    const headRows = rows.filter((row) => row.methods.includes("HEAD"));

    expect(unparsed).toEqual([]);
    expect(getRows.length).toBeGreaterThan(0);
    // Only /v1/health answers HEAD; any other line naming HEAD fails here.
    expect(headRows).toEqual([{ route: "/v1/health", methods: ["GET", "HEAD"] }]);
  });

  // Green before the fix, on the twin Fastify made; it must stay green on the declared route.
  it("keeps HEAD /v1/health answering 200 with an empty body", async () => {
    const res = await statusGet(h, "/v1/health", { method: "HEAD", host: APP });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
  });
});

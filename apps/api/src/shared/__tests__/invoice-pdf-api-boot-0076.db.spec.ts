import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";
import { closeHarness } from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import { openDownloadHarness } from "../../modules/billing/__tests__/invoice-pdf-download-fixtures.ts";
import { redisDbUrl } from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { LoopbackS3Store } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import { createMigratedDb, dropDb, needEnv, urlForDb } from "./disposable-baseline-fixtures.ts";
import {
  clearAllPdfRateKeys,
  expectApiConfigVars,
  loopbackPdfEnv,
} from "./invoice-pdf-api-boot-fixtures.ts";

// Group 7a (catalogue part): creates its own disposable 0076-only database so it runs on any whole-baseline CI environment.
const REDIS_URL = redisDbUrl(15);
const DB_0076 = `eyadex_d_api_0076_${randomUUID().slice(0, 8)}`;
const DB_ENV_KEYS = ["DATABASE_URL", "AUTH_DATABASE_URL", "PLATFORM_DATABASE_URL"] as const;

let redis: Redis;
let store: LoopbackS3Store;

function saveDbEnv(): Map<string, string | undefined> {
  return new Map(DB_ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreDbEnv(saved: Map<string, string | undefined>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeAll(async () => {
  createMigratedDb(DB_0076, "0076");
  redis = new Redis(REDIS_URL);
  store = new LoopbackS3Store();
  await store.start();
  await clearAllPdfRateKeys(redis);
}, 60_000);

beforeEach(() => {
  store.reset();
});

// The database goes whatever the cleanup above did: a failure in beforeAll or in a test must not leave it behind.
afterAll(async () => {
  try {
    if (redis !== undefined) {
      await clearAllPdfRateKeys(redis);
      await redis.quit();
    }
    await store?.stop();
  } finally {
    dropDb(DB_0076);
  }
}, 30_000);

describe("invoice PDF boot catalogue proof — 0076 refusal and whole-baseline pin (Group 7a)", () => {
  it("rejects prove(app) with DATABASE_URL only and makes zero requests on the store when database is at 0076", async () => {
    const saved = saveDbEnv();
    const boot = composeInvoicePdfs(loopbackPdfEnv(store, "d2-0076-v1"));
    expect(boot).not.toBeNull();
    let h: Awaited<ReturnType<typeof openDownloadHarness>> | undefined;
    try {
      // Inside the try: the harness rewrites the three URLs before it can fail, and they are put back below.
      h = await openDownloadHarness(boot!.facets, {
        REDIS_URL,
        DATABASE_URL: urlForDb(needEnv("EYADEX_TEST_APP_URL"), DB_0076),
        AUTH_DATABASE_URL: urlForDb(needEnv("EYADEX_TEST_AUTH_URL"), DB_0076),
        PLATFORM_DATABASE_URL: urlForDb(needEnv("EYADEX_TEST_PLATFORM_URL"), DB_0076),
      });
      let caught: unknown;
      try {
        await boot!.prove(h.app);
      } catch (error) {
        caught = error;
      }
      expectApiConfigVars(caught, ["DATABASE_URL"]);
      expect(store.requests).toEqual([]);
    } finally {
      try {
        await closeHarness(h);
        await boot!.release();
      } finally {
        restoreDbEnv(saved);
      }
    }
  });

  it("resolves prove(app) on the default whole-baseline database with exactly one GetBucketVersioning request", async () => {
    const boot = composeInvoicePdfs(loopbackPdfEnv(store, "d2-baseline-v1"));
    expect(boot).not.toBeNull();
    let h: Awaited<ReturnType<typeof openDownloadHarness>> | undefined;
    try {
      h = await openDownloadHarness(boot!.facets, { REDIS_URL });
      await expect(boot!.prove(h.app)).resolves.toBeUndefined();
      expect(store.requests).toHaveLength(1);
      expect(store.requests[0]?.operation).toBe("GetBucketVersioning");
      expect(store.requests[0]?.principal).toBe("reader");
    } finally {
      await closeHarness(h);
      await boot!.release();
    }
  });
});

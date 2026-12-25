import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";
import { closeHarness } from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import { openDownloadHarness } from "../../modules/billing/__tests__/invoice-pdf-download-fixtures.ts";
import { redisDbUrl } from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { LoopbackS3Store } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import {
  clearAllPdfRateKeys,
  expectApiConfigVars,
  loopbackPdfEnv,
} from "./invoice-pdf-api-boot-fixtures.ts";

// Group 7a (catalogue part): intended to run against eyadex_0076 (migrated through 0076 only).
const REDIS_URL = redisDbUrl(15);
let redis: Redis;
let store: LoopbackS3Store;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  store = new LoopbackS3Store();
  await store.start();
  await clearAllPdfRateKeys(redis);
});

afterAll(async () => {
  await clearAllPdfRateKeys(redis);
  await store?.stop();
  await redis?.quit();
});

describe("invoice PDF boot catalogue refusal on 0076-only database (Group 7a)", () => {
  it("rejects prove(app) with DATABASE_URL only and makes zero requests on the store", async () => {
    const boot = composeInvoicePdfs(loopbackPdfEnv(store, "d2-0076-v1"));
    expect(boot).not.toBeNull();
    const h = await openDownloadHarness(boot!.facets, { REDIS_URL });
    try {
      let caught: unknown;
      try {
        await boot!.prove(h.app);
      } catch (error) {
        caught = error;
      }
      expectApiConfigVars(caught, ["DATABASE_URL"]);
      expect(store.requests).toEqual([]);
    } finally {
      await closeHarness(h);
      await boot!.release();
    }
  });
});

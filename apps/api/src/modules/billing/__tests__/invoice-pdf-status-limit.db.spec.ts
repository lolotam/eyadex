import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearStatusRateKeys,
  listStatusRateKeys,
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P7: enabled status route limiter (60/min per user in clinic, 600/min per clinic), Redis DB 4.
const REDIS_URL = redisDbUrl(4);
let h: Harness;
let C: FinanceClinic;
let invoice: { id: string; number: string };
let invoiceR: { id: string; number: string };
let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearStatusRateKeys(redis);
  h = await openStatusHarness({ invoicePdfStatus: { rendererRevision: "test-v1" } }, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoice = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  invoiceR = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchR), C.branchR);
});

beforeEach(async () => {
  await clearStatusRateKeys(redis);
});

afterAll(async () => {
  await clearStatusRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("invoice PDF status rate limiter (P7)", () => {
  it("refuses the 61st call of one member with 429 rate_limited without affecting another member", async () => {
    for (let i = 1; i <= 60; i++) {
      const res = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: C.admin.cookie,
      });
      expect(res.statusCode).toBe(200);
    }
    const blocked = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().code).toBe("rate_limited");
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    const otherMember = await statusGet(h, `/v1/invoices/${invoiceR.id}/pdf/status`, {
      cookie: C.desk.cookie,
    });
    expect(otherMember.statusCode).toBe(200);
  });

  it("uses only the invoice-pdf-status label and stores HMAC keys without raw ids", async () => {
    await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, { cookie: C.admin.cookie });
    const keys = await listStatusRateKeys(redis);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key).toMatch(/^eyadex:rl:clinic:invoice-pdf-status:(user|clinic):[0-9a-f]{64}$/);
      expect(key).not.toContain(C.clinicId);
      expect(key).not.toContain(C.admin.userId);
      expect(key).not.toContain(invoice.id);
    }
    expect(await redis.keys("eyadex:rl:*invoice-pdf-request*")).toEqual([]);
    expect(await redis.keys("eyadex:rl:*invoice-pdf-download*")).toEqual([]);
  });

  it("allows the member again once the window key expires in Redis", async () => {
    for (let i = 1; i <= 60; i++) {
      await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, { cookie: C.admin.cookie });
    }
    expect(
      (await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, { cookie: C.admin.cookie }))
        .statusCode,
    ).toBe(429);
    const keys = await listStatusRateKeys(redis);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) await redis.pexpireat(key, Date.now() - 1000);
    const afterWindow = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(afterWindow.statusCode).toBe(200);
  });

  it("fails closed with unmarked 503 unknown when Redis is unavailable", async () => {
    const down = await openStatusHarness(
      { invoicePdfStatus: { rendererRevision: "test-v1" } },
      { REDIS_URL: "redis://127.0.0.1:1" },
    );
    try {
      const res = await statusGet(down, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: C.admin.cookie,
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe("unknown");
      expect(res.json().details).toBeUndefined();
    } finally {
      await closeHarness(down);
    }
  });
});

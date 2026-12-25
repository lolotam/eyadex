import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearRequestRateKeys,
  freshKey,
  listRequestRateKeys,
  readKeyRows,
  releaseLiveJobs,
  requestPost,
  requestUrl,
} from "./invoice-pdf-request-fixtures.ts";
import {
  clearInvoiceJobs,
  clearStatusRateKeys,
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// Limiter for enabled POST /v1/invoices/:id/pdf (10/min user in clinic, 100/min clinic). Redis DB 9.
const REDIS_URL = redisDbUrl(9);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let C: FinanceClinic;
let invoice: { id: string; number: string };
let clinicMembers: { cookie: string; userId: string }[] = [];

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  await clearStatusRateKeys(redis);
  h = await openStatusHarness(
    {
      invoicePdfRequest: { rendererRevision: RENDERER },
      invoicePdfStatus: { rendererRevision: RENDERER },
    },
    { REDIS_URL },
  );
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoice = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  const role = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
  clinicMembers = [C.admin];
  for (let i = 0; i < 10; i++) {
    clinicMembers.push(await memberOn(h, C.admin, role));
  }
  await invalidate.clinicChanged(C.clinicId);
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearStatusRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (redis) await clearStatusRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

describe("invoice PDF request rate limiter", () => {
  it("refuses the 11th call of one member with 429 rate_limited and Retry-After 1..60, counting replays", async () => {
    const key = freshKey();
    for (let i = 1; i <= 10; i++) {
      // First call creates the key; calls 2..10 replay it and are counted toward the limit.
      const res = await requestPost(h, requestUrl(invoice.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect(res.statusCode).toBe(202);
    }
    const limitedKey = freshKey();
    const blocked = await requestPost(h, requestUrl(invoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: limitedKey,
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().code).toBe("rate_limited");
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, limitedKey)).toEqual([]);
  });

  it("refuses the 101st call of a clinic across members with 429 rate_limited", async () => {
    // 10 members x 10 calls = 100 allowed calls without tripping any per-user limit.
    for (let m = 0; m < 10; m++) {
      const member = clinicMembers[m]!;
      const key = freshKey();
      for (let i = 1; i <= 10; i++) {
        const res = await requestPost(h, requestUrl(invoice.id), {
          cookie: member.cookie,
          idempotencyKey: key,
        });
        expect(res.statusCode).toBe(202);
      }
    }
    const eleventhMember = clinicMembers[10]!;
    const blockedKey = freshKey();
    const blocked = await requestPost(h, requestUrl(invoice.id), {
      cookie: eleventhMember.cookie,
      idempotencyKey: blockedKey,
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().code).toBe("rate_limited");
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(await readKeyRows(h.owner, C.clinicId, eleventhMember.userId, blockedKey)).toEqual([]);
  });

  it("keeps request and status limits separate and stores only HMAC keys", async () => {
    const reqKey = freshKey();
    for (let i = 1; i <= 10; i++) {
      expect(
        (
          await requestPost(h, requestUrl(invoice.id), {
            cookie: C.admin.cookie,
            idempotencyKey: reqKey,
          })
        ).statusCode,
      ).toBe(202);
    }
    expect(
      (await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, { cookie: C.admin.cookie }))
        .statusCode,
    ).toBe(200);

    const keys = await listRequestRateKeys(redis);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key).toMatch(/^eyadex:rl:clinic:invoice-pdf-request:(user|clinic):[0-9a-f]{64}$/);
      expect(key).not.toContain(C.clinicId);
      expect(key).not.toContain(C.admin.userId);
      expect(key).not.toContain(invoice.id);
    }

    await clearRequestRateKeys(redis);
    await clearStatusRateKeys(redis);
    for (let i = 1; i <= 60; i++) {
      expect(
        (await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, { cookie: C.admin.cookie }))
          .statusCode,
      ).toBe(200);
    }
    expect(
      (
        await requestPost(h, requestUrl(invoice.id), {
          cookie: C.admin.cookie,
          idempotencyKey: reqKey,
        })
      ).statusCode,
    ).toBe(202);
  });

  it("fails closed with unmarked 503 unknown and claims nothing when Redis is unavailable", async () => {
    const down = await openStatusHarness(
      { invoicePdfRequest: { rendererRevision: RENDERER } },
      { REDIS_URL: "redis://127.0.0.1:1" },
    );
    try {
      const key = freshKey();
      const res = await requestPost(down, requestUrl(invoice.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe("unknown");
      expect(res.json().details).toBeUndefined();
      expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
    } finally {
      await closeHarness(down);
    }
  });
});

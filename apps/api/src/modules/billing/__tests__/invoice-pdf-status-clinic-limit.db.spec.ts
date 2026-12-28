import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
  clearStatusRateKeys,
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P7 clinic-wide limiter proof (600/min per clinic across replicas), isolated on Redis logical DB 7.
const REDIS_URL = redisDbUrl(7);
let h: Harness;
let C: FinanceClinic;
let invoice: { id: string; number: string };
let redis: Redis;
const members: { cookie: string }[] = [];

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearStatusRateKeys(redis);
  h = await openStatusHarness({ invoicePdfStatus: { rendererRevision: "test-v1" } }, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoice = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  const role = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
  // 11 members × up to 60 calls each lets the clinic reach 600 without hitting any per-user limit.
  for (let i = 0; i < 11; i += 1) {
    members.push(await memberOn(h, C.admin, role));
  }
  await invalidate.clinicChanged(C.clinicId);
}, 120_000);

afterAll(async () => {
  await clearStatusRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("invoice PDF status clinic-wide limiter (P7)", () => {
  it("allows the 600th clinic call and refuses the 601st with 429 rate_limited and Retry-After", async () => {
    let sent = 0;
    for (let m = 0; m < 10; m += 1) {
      for (let i = 0; i < 55; i += 1) {
        const res = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
          cookie: members[m]!.cookie,
        });
        expect(res.statusCode).toBe(200);
        sent += 1;
      }
    }
    const eleventh = members[10]!;
    for (let i = 0; i < 49; i += 1) {
      const res = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: eleventh.cookie,
      });
      expect(res.statusCode).toBe(200);
      sent += 1;
    }
    expect(sent).toBe(599);

    const sixHundredth = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: eleventh.cookie,
    });
    expect(sixHundredth.statusCode).toBe(200);

    const sixHundredFirst = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: eleventh.cookie,
    });
    expect(sixHundredFirst.statusCode).toBe(429);
    expect(sixHundredFirst.json().code).toBe("rate_limited");
    const retryAfter = Number(sixHundredFirst.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  }, 120_000);
});

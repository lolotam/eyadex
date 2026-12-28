import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { INVOICE_PDF_DOWNLOAD_RATE_LIMIT } from "../ports/tokens.ts";
import { traceTenantSql } from "./invoice-pdf-request-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearDownloadRateKeys,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectRefusalNoDocument,
  listDownloadRateKeys,
  openDownloadHarness,
  pdfOpenAuditsSince,
} from "./invoice-pdf-download-fixtures.ts";
import { redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P13 HTTP / P7: download rate limiter (10/min per user in clinic, 100/min per clinic), Redis DB 11.
const REDIS_URL = redisDbUrl(11);
const RENDERER = "c2-limit-v1";
let h: Harness;
let C: FinanceClinic;
let invoice: { id: string; number: string };
let invoiceR: { id: string; number: string };
let redis: Redis;
const store = createDownloadObjects(() => {
  throw new Error("should_not_fetch");
});

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearDownloadRateKeys(redis);
  h = await openDownloadHarness(
    { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
    { REDIS_URL },
  );
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoice = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  invoiceR = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchR), C.branchR);
});

beforeEach(async () => {
  store.calls.length = 0;
  await clearDownloadRateKeys(redis);
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("invoice PDF download rate limiter (P13 HTTP / P7)", () => {
  it("refuses the 11th call of one member with 429 rate_limited without affecting another member", async () => {
    const since = new Date();
    for (let i = 1; i <= 10; i++) {
      const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(res, 409, "pdf_request_required");
    }
    const blocked = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(blocked, 429, "rate_limited", { expectNoRetryAfter: false });
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    const otherMember = await downloadGet(h, downloadUrl(invoiceR.id), { cookie: C.desk.cookie });
    expectRefusalNoDocument(otherMember, 409, "pdf_request_required");
    expect(store.calls).toEqual([]);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("stores only HMAC keys under invoice-pdf-download, separate from status and request", async () => {
    await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    const keys = await listDownloadRateKeys(redis);
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key).toMatch(/^eyadex:rl:clinic:invoice-pdf-download:(user|clinic):[0-9a-f]{64}$/);
      expect(key).not.toContain(C.clinicId);
      expect(key).not.toContain(C.admin.userId);
      expect(key).not.toContain(invoice.id);
    }
    expect(await redis.keys("eyadex:rl:*invoice-pdf-status*")).toEqual([]);
    expect(await redis.keys("eyadex:rl:*invoice-pdf-request*")).toEqual([]);
  });

  it("allows calls again once the Redis window expires", async () => {
    for (let i = 1; i <= 10; i++) {
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    }
    expect(
      (await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie })).statusCode,
    ).toBe(429);
    for (const key of await listDownloadRateKeys(redis)) {
      await redis.pexpireat(key, Date.now() - 1000);
    }
    const after = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(after, 409, "pdf_request_required");
  });

  it("blocks the 101st clinic call across 11 members, charges once per call, and reads no state when limited (B3)", async () => {
    const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    const roleId = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const members: Array<{ cookie: string }> = [];
    for (let i = 0; i < 11; i++) {
      members.push(await memberOn(h, C.admin, roleId, { allBranches: true }));
    }
    await invalidate.clinicChanged(C.clinicId);
    const limiter = h.app.get(INVOICE_PDF_DOWNLOAD_RATE_LIMIT) as {
      charge: (ids: { clinicId: string; userId: string }) => Promise<number | null>;
    };
    const chargeSpy = vi.spyOn(limiter, "charge");
    try {
      for (let i = 0; i < 100; i++) {
        const member = members[i % 10]!;
        const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: member.cookie });
        expectRefusalNoDocument(res, 409, "pdf_request_required");
      }
      expect(chargeSpy).toHaveBeenCalledTimes(100);

      const sinceBlocked = new Date();
      const { result: blocked, queries } = await traceTenantSql(h, () =>
        downloadGet(h, downloadUrl(invoice.id), { cookie: members[10]!.cookie }),
      );
      expectRefusalNoDocument(blocked, 429, "rate_limited", { expectNoRetryAfter: false });
      const retryAfter = Number(blocked.headers["retry-after"]);
      expect(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60).toBe(true);
      expect(chargeSpy).toHaveBeenCalledTimes(101);
      expect(queries.filter((q) => /invoice_pdf_|invoices\b/i.test(q))).toEqual([]);
      expect(store.calls).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, sinceBlocked)).toEqual([]);
    } finally {
      chargeSpy.mockRestore();
    }
  });

  it("fails closed with unmarked 503 unknown when Redis is unavailable", async () => {
    const down = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL: "redis://127.0.0.1:1" },
    );
    try {
      const res = await downloadGet(down, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(res, 503, "unknown");
      expect(res.json().details).toBeUndefined();
      expect(store.calls).toEqual([]);
    } finally {
      await closeHarness(down);
    }
  });
});

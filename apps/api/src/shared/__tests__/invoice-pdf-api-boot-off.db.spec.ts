import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Database } from "@eyadex/db";

import { DATABASE } from "../database.provider.ts";
import { LoopbackS3Store } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import {
  closeHarness,
  type Harness,
} from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import {
  AUTHORIZATION_INVALIDATOR,
  type AuthorizationInvalidator,
} from "../../modules/identity/index.ts";
import { patientIn } from "../../modules/medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "../../modules/billing/__tests__/billing-fixtures.ts";
import {
  freshKey,
  requestPost,
  requestUrl,
} from "../../modules/billing/__tests__/invoice-pdf-request-fixtures.ts";
import {
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import {
  clearAllPdfRateKeys,
  LEDGER_RELATIONS,
  listAllPdfRateKeys,
  traceAllDatabaseSql,
} from "./invoice-pdf-api-boot-fixtures.ts";

// Group 1b: must pass unchanged on BOTH the whole baseline (eyadex_p5d2) AND 0076-only (eyadex_0076).
const REDIS_URL = redisDbUrl(13);
let redis: Redis;
let store: LoopbackS3Store;
let h: Harness;
let C: FinanceClinic;
let invoice: { id: string; number: string };

function expectNoLedgerSql(queries: readonly string[]): void {
  for (const query of queries) {
    for (const relation of LEDGER_RELATIONS) {
      expect(query, `unexpected ledger reference ${relation}`).not.toContain(relation);
    }
  }
}

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  store = new LoopbackS3Store();
  await store.start();
  await clearAllPdfRateKeys(redis);
  h = await openStatusHarness({}, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoice = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
});

afterAll(async () => {
  await clearAllPdfRateKeys(redis);
  await closeHarness(h);
  await store?.stop();
  await redis?.quit();
});

describe("routed clinic app with invoice PDF facets absent (Group 1b)", () => {
  it("serves health and an ordinary clinic request, and refuses the three PDF routes with pdf_unavailable only after access", async () => {
    const db = h.app.get<Database>(DATABASE);
    const traced = await traceAllDatabaseSql(db, async () => {
      const health = await statusGet(h, "/v1/health");
      expect(health.statusCode).toBe(200);

      const me = await statusGet(h, "/v1/me", { cookie: C.admin.cookie });
      expect(me.statusCode).toBe(200);

      // No session -> 401 without marker on all three routes.
      const status401 = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`);
      const post401 = await requestPost(h, requestUrl(invoice.id), { idempotencyKey: freshKey() });
      const get401 = await statusGet(h, `/v1/invoices/${invoice.id}/pdf`);
      for (const res of [status401, post401, get401]) {
        expect(res.statusCode).toBe(401);
        expect(res.json()["details"]).toBeUndefined();
      }

      // Member without invoice grant -> 403 without marker on all three routes.
      const status403 = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: C.priceReader.cookie,
      });
      const post403 = await requestPost(h, requestUrl(invoice.id), {
        cookie: C.priceReader.cookie,
        idempotencyKey: freshKey(),
      });
      const get403 = await statusGet(h, `/v1/invoices/${invoice.id}/pdf`, {
        cookie: C.priceReader.cookie,
      });
      for (const res of [status403, post403, get403]) {
        expect(res.statusCode).toBe(403);
        expect(res.json()["details"]).toBeUndefined();
      }

      // Authorized member -> 503 unknown with details.code = "pdf_unavailable" only.
      const status503 = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: C.admin.cookie,
      });
      const post503 = await requestPost(h, requestUrl(invoice.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      });
      const get503 = await statusGet(h, `/v1/invoices/${invoice.id}/pdf`, {
        cookie: C.admin.cookie,
      });
      for (const res of [status503, post503, get503]) {
        expect(res.statusCode).toBe(503);
        expect(res.json()["code"]).toBe("unknown");
        expect(res.json()["details"]).toStrictEqual({ code: "pdf_unavailable" });
      }

      // HEAD on status and download -> empty 404 unauthenticated and authorized.
      for (const url of [
        `/v1/invoices/${invoice.id}/pdf/status`,
        `/v1/invoices/${invoice.id}/pdf`,
      ]) {
        const unauthHead = await statusGet(h, url, { method: "HEAD" });
        const authHead = await statusGet(h, url, { method: "HEAD", cookie: C.admin.cookie });
        expect(unauthHead.statusCode).toBe(404);
        expect(unauthHead.body).toBe("");
        expect(authHead.statusCode).toBe(404);
        expect(authHead.body).toBe("");
      }
    });

    expectNoLedgerSql(traced.queries);
    expect(await listAllPdfRateKeys(redis)).toEqual([]);
    expect(store.requests).toEqual([]);
  });

  it("keeps the legacy renderer override answering its own bytes on GET /v1/invoices/:id/pdf", async () => {
    const legacyBytes = Buffer.from("%PDF-1.7\n%LEGACY_OFF_PIN\n", "utf8");
    const render = vi.fn(async () => legacyBytes);
    const legacy = await openStatusHarness({ invoicePdf: { render } }, { REDIS_URL });
    try {
      const res = await statusGet(legacy, `/v1/invoices/${invoice.id}/pdf`, {
        cookie: C.admin.cookie,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.rawPayload.equals(legacyBytes)).toBe(true);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      await closeHarness(legacy);
    }
  });
});

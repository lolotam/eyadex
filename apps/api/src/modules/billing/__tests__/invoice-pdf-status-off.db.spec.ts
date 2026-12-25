import { randomUUID } from "node:crypto";

import type { Database, Tx } from "@eyadex/db";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { INVOICE_PDF_STATUS } from "../ports/tokens.ts";
import {
  InvoicePdfStatusReads,
  UnavailableInvoicePdfStatus,
} from "../queries/invoice-pdf-status.ts";
import {
  auditSince,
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

// P6 + P7a: must run unchanged on a database migrated through 0076 only. Uses Redis DB 1.
const REDIS_URL = redisDbUrl(1);
let h: Harness;
let C: FinanceClinic;
let otherC: FinanceClinic;
let invoiceD: { id: string; number: string };
let foreignInvoice: { id: string; number: string };
let redis: Redis;
let ledgerTablesPresent = false;

function sqlTextOf(query: unknown): string {
  if (typeof query === "string") return query;
  if (query && typeof query === "object" && "queryChunks" in query) {
    const chunks = (query as { queryChunks: unknown[] }).queryChunks;
    return chunks
      .map((chunk) => {
        if (typeof chunk === "string") return chunk;
        if (chunk && typeof chunk === "object" && "value" in chunk) {
          const value = (chunk as { value: unknown }).value;
          return Array.isArray(value) ? value.join("") : String(value);
        }
        return "";
      })
      .join("");
  }
  return "";
}

async function traceTenantSql<T>(
  run: () => Promise<T>,
  target: Harness = h,
): Promise<{ result: T; queries: string[] }> {
  const db = target.app.get<Database>(DATABASE);
  const original = db.withTenant;
  const queries: string[] = [];
  const wrapped: Database["withTenant"] = <U>(clinicId: string, fn: (tx: Tx) => Promise<U>) =>
    original.call(db, clinicId, (tx: Tx) => {
      const proxy = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "execute") {
            return (query: unknown) => {
              queries.push(sqlTextOf(query));
              return target.execute(query as Parameters<Tx["execute"]>[0]);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return fn(proxy);
    }) as Promise<U>;
  (db as { withTenant: Database["withTenant"] }).withTenant = wrapped;
  try {
    const result = await run();
    return { result, queries };
  } finally {
    (db as { withTenant: Database["withTenant"] }).withTenant = original;
  }
}

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearStatusRateKeys(redis);

  h = await openStatusHarness({}, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  otherC = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  await setPrefixes(h, otherC);
  invoiceD = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  foreignInvoice = await manualInvoice(
    h,
    otherC.admin.cookie,
    await patientIn(h, otherC, otherC.branchD),
    otherC.branchD,
  );
  const [present] = await h.owner<{ ok: boolean }[]>`
    SELECT to_regclass('public.invoice_pdf_jobs') IS NOT NULL AS ok`;
  ledgerTablesPresent = present?.ok === true;
});

afterAll(async () => {
  await clearStatusRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("GET /v1/invoices/:id/pdf/status off gate (P6)", () => {
  it("binds UnavailableInvoicePdfStatus when off and InvoicePdfStatusReads when on", async () => {
    expect(h.app.get(INVOICE_PDF_STATUS)).toBeInstanceOf(UnavailableInvoicePdfStatus);
    const on = await openStatusHarness(
      { invoicePdfStatus: { rendererRevision: "test-v1" } },
      { REDIS_URL },
    );
    try {
      expect(on.app.get(INVOICE_PDF_STATUS)).toBeInstanceOf(InvoicePdfStatusReads);
    } finally {
      await closeHarness(on);
    }
  });

  it("answers 503 pdf_unavailable with no ledger/revision/idempotency SQL, retry-after, audit, or limiter key", async () => {
    const since = new Date();
    const { result: res, queries } = await traceTenantSql(() =>
      statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, { cookie: C.admin.cookie }),
    );
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("unknown");
    expect(res.json().details).toStrictEqual({ code: "pdf_unavailable" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["retry-after"]).toBeUndefined();
    for (const q of queries) {
      expect(q).not.toMatch(/invoice_pdf_|pdf_display_revision|idempotency/i);
    }
    expect(await auditSince(h, C.clinicId, since)).toEqual([]);
    expect(await listStatusRateKeys(redis)).toEqual([]);
  });

  it("answers 404 without the marker or forbidden SQL for invisible, foreign, or malformed ids", async () => {
    const { result: responses, queries } = await traceTenantSql(() =>
      Promise.all([
        statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, { cookie: C.desk.cookie }),
        statusGet(h, `/v1/invoices/${foreignInvoice.id}/pdf/status`, { cookie: C.admin.cookie }),
        statusGet(h, "/v1/invoices/not-a-uuid/pdf/status", { cookie: C.admin.cookie }),
      ]),
    );
    for (const res of responses) {
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("not_found");
      expect(res.json().details).toBeUndefined();
    }
    for (const q of queries) {
      expect(q).not.toMatch(/invoice_pdf_|pdf_display_revision|idempotency/i);
    }
  });

  it("answers 401 without a session and touches no tenant SQL", async () => {
    const { result: res, queries } = await traceTenantSql(() =>
      statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`),
    );
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("unauthorized");
    expect(queries).toEqual([]);
  });

  it("leaves legacy GET /v1/invoices/:id/pdf working when a fake renderer is injected", async () => {
    const pdfBytes = Buffer.from("%PDF-1.7-synthetic");
    const legacy = await openStatusHarness(
      { invoicePdf: { render: async () => pdfBytes } },
      { REDIS_URL },
    );
    try {
      const since = new Date();
      const res = await statusGet(legacy, `/v1/invoices/${invoiceD.id}/pdf`, {
        cookie: C.admin.cookie,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.rawPayload).toEqual(pdfBytes);
      const audits = await auditSince(legacy, C.clinicId, since);
      expect(audits).toHaveLength(1);
      expect(audits[0]?.["action"]).toBe("invoice.pdf_opened");
    } finally {
      await closeHarness(legacy);
    }
  });
});

describe("HEAD /v1/invoices/:id/pdf/status refusal before guard (P7a)", () => {
  it("answers 404 with empty body on the default off app even without a session", async () => {
    const since = new Date();
    const res = await statusGet(h, `/v1/invoices/${randomUUID()}/pdf/status`, { method: "HEAD" });
    expect(res.statusCode).toBe(404);
    expect(res.body).toBe("");
    expect(await auditSince(h, C.clinicId, since)).toEqual([]);
    const getRes = await statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(getRes.statusCode).toBe(503);
  });

  it("answers 404 with empty body when invoicePdfStatus is enabled (unauthenticated and authenticated), with zero SQL or limiter keys", async () => {
    const on = await openStatusHarness(
      { invoicePdfStatus: { rendererRevision: "test-v1" } },
      { REDIS_URL },
    );
    try {
      const since = new Date();
      const head = await statusGet(on, `/v1/invoices/${invoiceD.id}/pdf/status`, {
        method: "HEAD",
      });
      expect(head.statusCode).toBe(404);
      expect(head.body).toBe("");
      const { result: authHead, queries } = await traceTenantSql(
        () =>
          statusGet(on, `/v1/invoices/${invoiceD.id}/pdf/status`, {
            method: "HEAD",
            cookie: C.admin.cookie,
          }),
        on,
      );
      expect(authHead.statusCode).toBe(404);
      expect(authHead.body).toBe("");
      expect(queries).toEqual([]);
      expect(await listStatusRateKeys(redis)).toEqual([]);
      expect(await auditSince(on, C.clinicId, since)).toEqual([]);
      if (ledgerTablesPresent) {
        const getRes = await statusGet(on, `/v1/invoices/${invoiceD.id}/pdf/status`, {
          cookie: C.admin.cookie,
        });
        expect(getRes.statusCode).toBe(200);
      }
    } finally {
      await closeHarness(on);
    }
  });

  it("leaves HEAD /v1/health unaffected", async () => {
    const res = await statusGet(h, "/v1/health", { method: "HEAD" });
    expect(res.statusCode).toBe(200);
  });
});

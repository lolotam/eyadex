import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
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
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P6 + P7a: must run unchanged on a database migrated through 0076 only. Never touch any ledger table
// row or pdf_display_revision column here; the revoke step tolerates missing tables (42P01).
let h: Harness;
let C: FinanceClinic;
let otherC: FinanceClinic;
let invoiceD: { id: string; number: string };
let foreignInvoice: { id: string; number: string };
let redis: Redis;
let ledgerTablesPresent = false;

beforeAll(async () => {
  const redisUrl = process.env["EYADEX_TEST_REDIS_URL"] ?? "";
  if (redisUrl === "") throw new Error("EYADEX_TEST_REDIS_URL is not set — see CI db job");
  redis = new Redis(redisUrl);
  await clearStatusRateKeys(redis);

  h = await openStatusHarness();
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

  // Proof that the off gate never selects the ledger tables (skipped cleanly on pre-0077 databases).
  const [present] = await h.owner<{ ok: boolean }[]>`
    SELECT to_regclass('public.invoice_pdf_jobs') IS NOT NULL AS ok`;
  ledgerTablesPresent = present?.ok === true;
  if (ledgerTablesPresent) {
    await h.owner.unsafe(
      "REVOKE SELECT ON invoice_pdf_jobs, invoice_pdf_upload_attempts, invoice_pdf_artifacts FROM eyadex_app",
    );
  }
});

afterAll(async () => {
  if (ledgerTablesPresent) {
    await h.owner.unsafe(
      "GRANT SELECT, INSERT ON invoice_pdf_jobs, invoice_pdf_upload_attempts, invoice_pdf_artifacts TO eyadex_app",
    );
    const appSql = postgres(process.env["EYADEX_TEST_APP_URL"]!, { max: 1 });
    try {
      await appSql.begin(async (tx) => {
        await tx`SELECT set_config('app.clinic_id', ${C.clinicId}, true)`;
        await tx`SELECT count(*) FROM invoice_pdf_jobs`;
        await tx`SELECT count(*) FROM invoice_pdf_upload_attempts`;
        await tx`SELECT count(*) FROM invoice_pdf_artifacts`;
      });
    } finally {
      await appSql.end();
    }
  }
  await closeHarness(h);
  await redis?.quit();
});

describe("GET /v1/invoices/:id/pdf/status off gate (P6)", () => {
  it("answers 503 with only the pdf_unavailable marker and no retry-after, audit, or limiter key", async () => {
    const since = new Date();
    const res = await statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("unknown");
    expect(res.json().details).toStrictEqual({ code: "pdf_unavailable" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(await auditSince(h, C.clinicId, since)).toEqual([]);
    expect(await listStatusRateKeys(redis)).toEqual([]);
  });

  it("answers 404 without the marker for invisible, foreign, or malformed invoice ids", async () => {
    const invisible = await statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, {
      cookie: C.desk.cookie,
    });
    const foreign = await statusGet(h, `/v1/invoices/${foreignInvoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    const malformed = await statusGet(h, "/v1/invoices/not-a-uuid/pdf/status", {
      cookie: C.admin.cookie,
    });
    for (const res of [invisible, foreign, malformed]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("not_found");
      expect(res.json().details).toBeUndefined();
    }
  });

  it("answers 401 without a session", async () => {
    const res = await statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`);
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("unauthorized");
  });

  it("leaves legacy GET /v1/invoices/:id/pdf working when a fake renderer is injected", async () => {
    const pdfBytes = Buffer.from("%PDF-1.7-synthetic");
    const legacy = await openStatusHarness({ invoicePdf: { render: async () => pdfBytes } });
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

  it("answers 404 with empty body when invoicePdfStatus is enabled, while GET answers 200", async () => {
    const on = await openStatusHarness({ invoicePdfStatus: { rendererRevision: "test-v1" } });
    try {
      const since = new Date();
      const head = await statusGet(on, `/v1/invoices/${invoiceD.id}/pdf/status`, {
        method: "HEAD",
      });
      expect(head.statusCode).toBe(404);
      expect(head.body).toBe("");
      expect(await auditSince(on, C.clinicId, since)).toEqual([]);
      if (ledgerTablesPresent) {
        // Only run when ledger tables exist; on 0076 the enabled status read cannot succeed.
        const getRes = await statusGet(on, `/v1/invoices/${invoiceD.id}/pdf/status`, {
          cookie: C.admin.cookie,
        });
        expect(getRes.statusCode).toBe(200);
      }
    } finally {
      await closeHarness(on);
    }
  });
});

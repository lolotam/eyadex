import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { INVOICE_PDFS } from "../ports/tokens.ts";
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
  listDownloadRateKeys,
  openDownloadHarness,
  pdfOpenAuditsSince,
} from "./invoice-pdf-download-fixtures.ts";
import { traceTenantSql } from "./invoice-pdf-request-fixtures.ts";
import { redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P2-13: HEAD refusal (on and off) with zero SQL, zero limiter keys, zero INVOICE_PDFS.open, and off GET checks.
const REDIS_URL = redisDbUrl(10);
let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
});

beforeEach(async () => {
  await clearDownloadRateKeys(redis);
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await redis?.quit();
});

describe("invoice PDF download HEAD refusal and off gate (P13 HTTP / P2-13)", () => {
  it("refuses HEAD with empty 404, zero SQL, zero limiter keys, and zero INVOICE_PDFS.open while off", async () => {
    const h: Harness = await openDownloadHarness({}, { REDIS_URL });
    try {
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C: FinanceClinic = await financeClinic(h, inv);
      await setPrefixes(h, C);
      const invoice = await manualInvoice(
        h,
        C.admin.cookie,
        await patientIn(h, C, C.branchD),
        C.branchD,
      );
      const legacySpy = vi.spyOn(h.app.get(INVOICE_PDFS) as { open: () => unknown }, "open");
      const since = new Date();
      for (const cookie of [undefined, C.admin.cookie]) {
        const { result: res, queries } = await traceTenantSql(h, () =>
          downloadGet(h, downloadUrl(invoice.id), { method: "HEAD", cookie }),
        );
        expect(res.statusCode).toBe(404);
        expect(res.body).toBe("");
        expect(res.headers["content-disposition"]).toBeUndefined();
        expect(queries).toEqual([]);
      }
      expect(legacySpy).not.toHaveBeenCalled();
      expect(await listDownloadRateKeys(redis)).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);

      // Off GET returns exact 503 pdf_unavailable marker with zero ledger SQL, audit, or limiter keys.
      const { result: offGet, queries: offQueries } = await traceTenantSql(h, () =>
        downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      );
      expect(offGet.statusCode).toBe(503);
      const body = offGet.json();
      expect(body["code"]).toBe("unknown");
      expect(body["details"]).toStrictEqual({ code: "pdf_unavailable" });
      expect(Object.keys(body["details"] as Record<string, unknown>)).toEqual(["code"]);
      expect(offQueries.filter((q) => /invoice_pdf_|pdf_display_revision/i.test(q))).toEqual([]);
      expect(await listDownloadRateKeys(redis)).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await closeHarness(h);
    }
  });

  it("refuses HEAD with empty 404, zero SQL, zero limiter keys, and zero GET while on", async () => {
    const store = createDownloadObjects(() => {
      throw new Error("should_not_fetch");
    });
    const h: Harness = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: "c2-head-v1", objects: store.objects } },
      { REDIS_URL },
    );
    try {
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C: FinanceClinic = await financeClinic(h, inv);
      await setPrefixes(h, C);
      const invoice = await manualInvoice(
        h,
        C.admin.cookie,
        await patientIn(h, C, C.branchD),
        C.branchD,
      );
      const since = new Date();
      for (const cookie of [undefined, C.admin.cookie]) {
        const { result: res, queries } = await traceTenantSql(h, () =>
          downloadGet(h, downloadUrl(invoice.id), { method: "HEAD", cookie }),
        );
        expect(res.statusCode).toBe(404);
        expect(res.body).toBe("");
        expect(queries).toEqual([]);
      }
      expect(store.calls).toEqual([]);
      expect(await listDownloadRateKeys(redis)).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await closeHarness(h);
    }
  });
});

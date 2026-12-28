import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  INVOICE_PDF_DOWNLOAD,
  INVOICE_PDF_DOWNLOAD_RATE_LIMIT,
  INVOICE_PDF_REQUEST,
  INVOICE_PDFS,
  PUBLIC_INVOICE_LINKS,
} from "../ports/tokens.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  buildHarnessSealedPdf,
  clearDownloadRateKeys,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectPdfDownloadHeaders,
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// B4, B5, B16, P2-5: module binding absent/present, off renderer override, never-called fallbacks on 409/503/200 (Redis DB 10).
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-binding-v1";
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

describe("invoice PDF download module binding, off renderer, and never-called fakes (B4 / B5 / B16)", () => {
  it("binds neither INVOICE_PDF_DOWNLOAD nor INVOICE_PDF_DOWNLOAD_RATE_LIMIT when absent, and one each when present (B16)", async () => {
    const off = await openDownloadHarness({}, { REDIS_URL });
    try {
      expect(() => off.app.get(INVOICE_PDF_DOWNLOAD, { strict: false })).toThrow();
      expect(() => off.app.get(INVOICE_PDF_DOWNLOAD_RATE_LIMIT, { strict: false })).toThrow();
    } finally {
      await closeHarness(off);
    }

    const store = createDownloadObjects(() => {
      throw new Error("unused");
    });
    const on = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    try {
      expect(on.app.get(INVOICE_PDF_DOWNLOAD)).toBeDefined();
      expect(on.app.get(INVOICE_PDF_DOWNLOAD_RATE_LIMIT)).toBeDefined();
    } finally {
      await closeHarness(on);
    }
  });

  it("keeps off GET returning the renderer override bytes unchanged (B5)", async () => {
    const legacyBytes = Buffer.from("%PDF-1.7\n%LEGACY_OVERRIDE\n", "utf8");
    const render = vi.fn(async () => legacyBytes);
    const off = await openDownloadHarness({ invoicePdf: { render } }, { REDIS_URL });
    try {
      const inv = off.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C = await financeClinic(off, inv);
      await setPrefixes(off, C);
      const invoice = await manualInvoice(
        off,
        C.admin.cookie,
        await patientIn(off, C, C.branchD),
        C.branchD,
      );
      expectPdfDownloadHeaders(
        await downloadGet(off, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        invoice.number,
        legacyBytes,
      );
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      await closeHarness(off);
    }
  });

  it("never calls INVOICE_PDFS, INVOICE_PDF_REQUEST, or PUBLIC_INVOICE_LINKS on 409, 503 object failure, or 200 (B4 / P2-5)", async () => {
    let failObject = false;
    const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();
    const store = createDownloadObjects((key) => {
      if (failObject) throw new Error("synthetic_store_boom");
      const item = sealedByKey.get(key);
      if (!item) throw new Error("missing_object");
      return streamOf(item.ciphertext, item.storedLength);
    });
    const h: Harness = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    try {
      const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
      const C: FinanceClinic = await financeClinic(h, inv);
      await setPrefixes(h, C);
      const patientId = await patientIn(h, C, C.branchD);
      const invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);

      const legacySpy = vi.spyOn(h.app.get(INVOICE_PDFS) as { open: () => unknown }, "open");
      const requestSpy = vi.spyOn(
        h.app.get(INVOICE_PDF_REQUEST) as { submit: () => unknown },
        "submit",
      );
      const publicSpy = vi.spyOn(
        h.app.get(PUBLIC_INVOICE_LINKS) as { open: () => unknown },
        "open",
      );

      // 409 missing
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        409,
        "pdf_request_required",
      );

      // 200 ready
      const gen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId,
        invoiceId: invoice.id,
      });
      const plain = makePdfBytes(512);
      const seeded = await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        byteLength: plain.byteLength,
      });
      sealedByKey.set(
        seeded.storageKey,
        await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain),
      );
      expectPdfDownloadHeaders(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        invoice.number,
        plain,
      );

      // 503 object failure
      failObject = true;
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        503,
        "pdf_render_failed",
      );

      expect(legacySpy).not.toHaveBeenCalled();
      expect(requestSpy).not.toHaveBeenCalled();
      expect(publicSpy).not.toHaveBeenCalled();
      await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    } finally {
      await closeHarness(h);
    }
  });
});

import { NestFactory } from "@nestjs/core";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { composeInvoicePdfs } from "../../app-invoice-pdfs.ts";
import { createApp } from "../../app.ts";
import { BillingModule } from "../../modules/billing/index.ts";
import {
  INVOICE_PDF_DOWNLOAD,
  INVOICE_PDF_DOWNLOAD_RATE_LIMIT,
  INVOICE_PDF_RATE_LIMIT,
  INVOICE_PDF_REQUEST,
  INVOICE_PDF_REQUEST_RATE_LIMIT,
  INVOICE_PDF_STATUS,
} from "../../modules/billing/ports/tokens.ts";
import { DownloadInvoicePdf } from "../../modules/billing/use-cases/download-invoice-pdf/download-invoice-pdf.ts";
import {
  InvoicePdfStatusReads,
  UnavailableInvoicePdfStatus,
} from "../../modules/billing/queries/invoice-pdf-status.ts";
import {
  SubmitInvoicePdf,
  UnavailableInvoicePdfRequest,
} from "../../modules/billing/use-cases/submit-invoice-pdf/submit-invoice-pdf.ts";
import {
  closeHarness,
  type Harness,
} from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import { openDownloadHarness } from "../../modules/billing/__tests__/invoice-pdf-download-fixtures.ts";
import { redisDbUrl } from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { LoopbackS3Store } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import {
  captureApiLogs,
  clearAllPdfRateKeys,
  closeWith,
  loopbackPdfEnv,
} from "./invoice-pdf-api-boot-fixtures.ts";

// Groups 5a, 5b, 5c, and 7d (regression pin). Uses Redis DB 13.
const REDIS_URL = redisDbUrl(13);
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

describe("BillingModule invoice PDF provider resolution (Groups 5a–5c, 7d)", () => {
  it("resolves unavailable classes and omits download/request limiters when facets are absent (5a)", async () => {
    const off: Harness = await openDownloadHarness({}, { REDIS_URL });
    try {
      expect(off.app.get(INVOICE_PDF_STATUS)).toBeInstanceOf(UnavailableInvoicePdfStatus);
      expect(off.app.get(INVOICE_PDF_REQUEST)).toBeInstanceOf(UnavailableInvoicePdfRequest);
      expect(() => off.app.get(INVOICE_PDF_DOWNLOAD, { strict: false })).toThrow();
      expect(() => off.app.get(INVOICE_PDF_REQUEST_RATE_LIMIT, { strict: false })).toThrow();
      expect(() => off.app.get(INVOICE_PDF_DOWNLOAD_RATE_LIMIT, { strict: false })).toThrow();
    } finally {
      await closeHarness(off);
    }
  });

  it("resolves all six tokens as enabled classes with three distinct limiters when composed on (5b)", async () => {
    const boot = composeInvoicePdfs(loopbackPdfEnv(store));
    expect(boot).not.toBeNull();
    const on: Harness = await openDownloadHarness(boot!.facets, { REDIS_URL });
    try {
      expect(on.app.get(INVOICE_PDF_STATUS)).toBeInstanceOf(InvoicePdfStatusReads);
      expect(on.app.get(INVOICE_PDF_REQUEST)).toBeInstanceOf(SubmitInvoicePdf);
      expect(on.app.get(INVOICE_PDF_DOWNLOAD)).toBeInstanceOf(DownloadInvoicePdf);
      const statusLimit = on.app.get(INVOICE_PDF_RATE_LIMIT);
      const requestLimit = on.app.get(INVOICE_PDF_REQUEST_RATE_LIMIT);
      const downloadLimit = on.app.get(INVOICE_PDF_DOWNLOAD_RATE_LIMIT);
      expect(statusLimit).toBeDefined();
      expect(requestLimit).toBeDefined();
      expect(downloadLimit).toBeDefined();
      expect(statusLimit).not.toBe(requestLimit);
      expect(statusLimit).not.toBe(downloadLimit);
      expect(requestLimit).not.toBe(downloadLimit);
    } finally {
      await closeHarness(on);
      await boot!.release();
    }
  });

  it("resolves standalone BillingModule.forRoot() without exports, facets, or FieldEncryptionModule (5c)", async () => {
    const saved = new Map<string, string | undefined>();
    for (const key of Object.keys(process.env)) {
      if (/^MEDICAL_(KEY_VERSION|INDEX_KEY|MASTER_KEY_)/.test(key)) {
        saved.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    try {
      const context = await NestFactory.createApplicationContext(BillingModule.forRoot(), {
        logger: false,
      });
      try {
        expect(context.get(INVOICE_PDF_STATUS)).toBeInstanceOf(UnavailableInvoicePdfStatus);
        expect(context.get(INVOICE_PDF_REQUEST)).toBeInstanceOf(UnavailableInvoicePdfRequest);
      } finally {
        await context.close();
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("keeps clean shutdown lines unchanged on explicit close and SIGTERM when facets are absent (7d)", async () => {
    const explicitLogs = captureApiLogs();
    const explicitApp = await createApp(
      { mountAuth: true, mountClinic: true },
      { logger: explicitLogs.logger },
    );
    await explicitApp.close();
    expect(explicitLogs.lines.map((line) => line["msg"])).toEqual([
      "api shutdown started",
      "api shutdown completed",
    ]);
    expect(explicitLogs.raw.join("\n")).not.toContain("invoice pdf reader cleanup failed");

    const signalLogs = captureApiLogs();
    const signalApp = await createApp(
      { mountAuth: true, mountClinic: true },
      { logger: signalLogs.logger },
    );
    await closeWith(signalApp, "SIGTERM");
    expect(signalLogs.lines.map((line) => line["msg"])).toEqual([
      "api shutdown started",
      "api shutdown completed",
    ]);
    expect(signalLogs.raw.join("\n")).not.toContain("invoice pdf reader cleanup failed");
    expect(store.requests).toEqual([]);
  });
});

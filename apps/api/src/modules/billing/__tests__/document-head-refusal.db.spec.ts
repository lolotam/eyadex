import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import type { Payment } from "@eyadex/contracts/finance";
import { reportExportResponseSchema } from "@eyadex/contracts/finance-reports";
import { SealedFile, fieldCipherFromEnv } from "@eyadex/secrets";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  APP,
  closeHarness,
  openHarness,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { send } from "../../appointments/__tests__/scheduling-fixtures.ts";
import { DOWNLOAD_REPORT_EXPORT, REPORT_EXPORT_FILES } from "../http/report-exports.controller.ts";
import type { ReportExportFiles } from "../ports/report-export-access.ts";
import { RECEIPT_PDFS } from "../ports/tokens.ts";
import type { ReceiptPdfs } from "../use-cases/receipt-pdf/receipt-pdf.ts";
import type { DownloadReportExport } from "../use-cases/report-exports/download-report-export.ts";
import {
  financeClinic,
  manualInvoice,
  namedPatient,
  pay,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import { traceTenantSql } from "./invoice-pdf-request-fixtures.ts";
import { redisDbUrl, statusGet } from "./invoice-pdf-status-fixtures.ts";

// Issue #230: HEAD on the export download and receipt PDF routes must answer empty 404 before guards.
const REDIS_URL = redisDbUrl(2);
const EXPORT_PLAINTEXT = Buffer.from("sample export");
const RECEIPT_PDF_BYTES = Buffer.from("%PDF-synthetic-head-refusal");

let redis: Redis;
let h: Harness;
let clinic: FinanceClinic;
let paymentViewer: Awaited<ReturnType<typeof memberOn>>;
let unpermittedExporter: Awaited<ReturnType<typeof memberOn>>;
let exportId: string;
let unpermittedExportId: string;
let payment: Payment;

const exportBytes = new Map<string, Buffer>();
const fileReads: string[] = [];
const receiptRenders: string[] = [];

const exportDownloadUrl = (id = exportId) => `/v1/finance-reports/exports/${id}/download`;
const receiptPdfUrl = (id = payment.id) => `/v1/payments/${id}/pdf`;

const sendHead = (url: string, cookie?: string) =>
  statusGet(h, url, { method: "HEAD", host: APP, cookie });

const sendGet = (url: string, cookie?: string) =>
  statusGet(h, url, { method: "GET", host: APP, cookie });

const clinicAuditsSince = (since: Date, filter?: { entityType: string; action: string }) =>
  filter === undefined
    ? h.owner<{ id: string; action: string; entity_type: string }[]>`
        SELECT id, action, entity_type FROM audit_log
        WHERE clinic_id = ${clinic.clinicId} AND created_at >= ${since}
        ORDER BY created_at, id`
    : h.owner<{ id: string; action: string; entity_type: string }[]>`
        SELECT id, action, entity_type FROM audit_log
        WHERE clinic_id = ${clinic.clinicId} AND created_at >= ${since}
          AND entity_type = ${filter.entityType} AND action = ${filter.action}
        ORDER BY created_at, id`;

async function seedReadyExport(cookie = clinic.admin.cookie): Promise<string> {
  const res = await send(h, cookie, "POST", "/v1/finance-reports/exports", {
    report: "daily_takings",
    from: "2026-01-01",
    to: "2026-12-31",
    format: "csv",
    language: "en",
  });
  expect(res.statusCode, res.body).toBe(202);
  const id = reportExportResponseSchema.parse(res.json()).export.id;
  const key = `clinic/${clinic.clinicId}/finance-exports/${id}/1.csv`;
  const artifact = await SealedFile.create(fieldCipherFromEnv(process.env), clinic.clinicId, {
    table: "finance_report_exports",
    column: "blob",
    rowId: `${id}:1`,
  });
  const parts: Buffer[] = [];
  try {
    await artifact.append(EXPORT_PLAINTEXT, new AbortController().signal);
    await artifact.finish();
    for await (const chunk of artifact.ciphertext()) parts.push(Buffer.from(chunk));
  } finally {
    await artifact.dispose();
  }
  const sealed = Buffer.concat(parts);
  exportBytes.set(key, sealed);
  await h.owner`UPDATE finance_report_exports
    SET status = 'done', attempt = 1, storage_key = ${key},
      byte_size = ${sealed.length}, plaintext_byte_size = ${EXPORT_PLAINTEXT.length},
      row_count = 1, finished_at = clock_timestamp(),
      expires_at = clock_timestamp() + interval '24 hours', patient_ids = NULL
    WHERE clinic_id = ${clinic.clinicId} AND id = ${id}`;
  await h.owner`INSERT INTO finance_report_export_blobs
    (clinic_id, id, export_id, attempt, storage_key, state, created_at, updated_at)
    VALUES (${clinic.clinicId}, ${randomUUID()}, ${id}, 1, ${key}, 'published',
      clock_timestamp(), clock_timestamp())`;
  return id;
}

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await redis.flushdb();
  h = await openHarness({ REDIS_URL }, true, {
    financeExports: {
      maxQueuedPerClinic: 10,
      files: {
        async get(key) {
          fileReads.push(key);
          const value = exportBytes.get(key);
          if (!value) throw new Error("missing fixture file");
          return Readable.from([value]);
        },
        async delete(key) {
          exportBytes.delete(key);
        },
      },
    },
    receiptPdf: {
      async render(_clinicId, source) {
        receiptRenders.push(source.id);
        return RECEIPT_PDF_BYTES;
      },
    },
  });
  const invalidator = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  clinic = await financeClinic(h, invalidator);
  const role = await customRole(h, clinic.clinicId, ["view:payments:branch"]);
  paymentViewer = await memberOn(h, clinic.admin, role, {
    allBranches: false,
    branchIds: [clinic.branchD],
  });
  const exportRole = await customRole(h, clinic.clinicId, [
    "view:report_takings:clinic",
    "view:payments:clinic",
  ]);
  unpermittedExporter = await memberOn(h, clinic.admin, exportRole);
  await invalidator.clinicChanged(clinic.clinicId);
  await setPrefixes(h, clinic);

  exportId = await seedReadyExport();
  unpermittedExportId = await seedReadyExport(unpermittedExporter.cookie);
  await h.owner`DELETE FROM role_permissions WHERE clinic_id = ${clinic.clinicId} AND role_id = ${exportRole}`;
  await invalidator.clinicChanged(clinic.clinicId);

  const invoice = await manualInvoice(
    h,
    clinic.admin.cookie,
    await namedPatient(h, clinic, clinic.branchD, "مراجع تجريبي"),
    clinic.branchD,
    "10000",
  );
  const paid = await pay(h, clinic.admin.cookie, invoice.id, {
    method: "knet",
    amountMinor: "4000",
    reference: "SYN-REF",
  });
  expect(paid.statusCode, paid.body).toBe(201);
  payment = paid.json().payment as Payment;
});

beforeEach(async () => {
  fileReads.length = 0;
  receiptRenders.length = 0;
  vi.restoreAllMocks();
  await redis.flushdb();
});

afterAll(async () => {
  await closeHarness(h);
  if (redis) {
    await redis.flushdb();
    await redis.quit();
  }
});

describe("document download HEAD refusal (issue #230)", () => {
  it("refuses HEAD on export download for a permitted member with empty 404, zero SQL, no file read and no audit, leaving GET intact", async () => {
    const downloadSpy = vi.spyOn(
      h.app.get<DownloadReportExport>(DOWNLOAD_REPORT_EXPORT),
      "download",
    );
    const filesSpy = vi.spyOn(h.app.get<ReportExportFiles>(REPORT_EXPORT_FILES), "get");
    const since = new Date();

    const { result: head, queries } = await traceTenantSql(h, () =>
      sendHead(exportDownloadUrl(), clinic.admin.cookie),
    );
    expect(head.statusCode, head.body).toBe(404);
    expect(head.body).toBe("");
    expect(head.headers["content-disposition"]).toBeUndefined();
    expect(queries).toEqual([]);
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(filesSpy).not.toHaveBeenCalled();
    expect(fileReads).toEqual([]);
    expect(await clinicAuditsSince(since)).toEqual([]);

    const get = await sendGet(exportDownloadUrl(), clinic.admin.cookie);
    expect(get.statusCode, get.body).toBe(200);
    expect(get.body).toBe(EXPORT_PLAINTEXT.toString("utf8"));
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(filesSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses HEAD on receipt PDF for a permitted member with empty 404, zero SQL, no render and no audit, leaving GET intact", async () => {
    const openSpy = vi.spyOn(h.app.get<ReceiptPdfs>(RECEIPT_PDFS), "open");
    const since = new Date();

    const { result: head, queries } = await traceTenantSql(h, () =>
      sendHead(receiptPdfUrl(), paymentViewer.cookie),
    );
    expect(head.statusCode, head.body).toBe(404);
    expect(head.body).toBe("");
    expect(head.headers["content-disposition"]).toBeUndefined();
    expect(queries).toEqual([]);
    expect(openSpy).not.toHaveBeenCalled();
    expect(receiptRenders).toEqual([]);
    expect(
      await clinicAuditsSince(since, { entityType: "payment", action: "payment.pdf_opened" }),
    ).toEqual([]);

    const get = await sendGet(receiptPdfUrl(), paymentViewer.cookie);
    expect(get.statusCode, get.body).toBe(200);
    expect(get.rawPayload.equals(RECEIPT_PDF_BYTES)).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(receiptRenders).toEqual([payment.id]);
  });

  it("refuses HEAD on export download before guards for unauthenticated and unpermitted callers with empty 404 and zero SQL", async () => {
    const downloadSpy = vi.spyOn(
      h.app.get<DownloadReportExport>(DOWNLOAD_REPORT_EXPORT),
      "download",
    );
    const filesSpy = vi.spyOn(h.app.get<ReportExportFiles>(REPORT_EXPORT_FILES), "get");
    const since = new Date();

    for (const [id, cookie] of [
      [exportId, undefined],
      [unpermittedExportId, unpermittedExporter.cookie],
    ] as const) {
      const { result: res, queries } = await traceTenantSql(h, () =>
        sendHead(exportDownloadUrl(id), cookie),
      );
      expect(res.statusCode, res.body).toBe(404);
      expect(res.body).toBe("");
      expect(res.headers["content-disposition"]).toBeUndefined();
      expect(queries).toEqual([]);
    }
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(filesSpy).not.toHaveBeenCalled();
    expect(fileReads).toEqual([]);
    expect(await clinicAuditsSince(since)).toEqual([]);
  });

  it("refuses HEAD on receipt PDF before guards for unauthenticated and unpermitted callers with empty 404 and zero SQL", async () => {
    const openSpy = vi.spyOn(h.app.get<ReceiptPdfs>(RECEIPT_PDFS), "open");
    const since = new Date();

    for (const cookie of [undefined, clinic.desk.cookie]) {
      const { result: res, queries } = await traceTenantSql(h, () =>
        sendHead(receiptPdfUrl(), cookie),
      );
      expect(res.statusCode, res.body).toBe(404);
      expect(res.body).toBe("");
      expect(res.headers["content-disposition"]).toBeUndefined();
      expect(queries).toEqual([]);
    }
    expect(openSpy).not.toHaveBeenCalled();
    expect(receiptRenders).toEqual([]);
    expect(
      await clinicAuditsSince(since, { entityType: "payment", action: "payment.pdf_opened" }),
    ).toEqual([]);
  });
});

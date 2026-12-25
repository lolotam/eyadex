import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Database } from "@eyadex/db";

import { composeInvoicePdfs, type InvoicePdfBoot } from "../../app-invoice-pdfs.ts";
import {
  AUTH_RATE_LIMIT,
  AUTHORIZATION_INVALIDATOR,
  type AuthRateLimit,
  type AuthorizationInvalidator,
} from "../../modules/identity/index.ts";
import {
  closeHarness,
  type Harness,
} from "../../modules/identity/auth/__tests__/auth-http-harness.ts";
import { patientIn } from "../../modules/medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "../../modules/billing/__tests__/billing-fixtures.ts";
import {
  buildHarnessSealedPdf,
  downloadGet,
  downloadUrl,
  expectPdfDownloadHeaders,
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
} from "../../modules/billing/__tests__/invoice-pdf-download-fixtures.ts";
import {
  freshKey,
  requestPost,
  requestUrl,
} from "../../modules/billing/__tests__/invoice-pdf-request-fixtures.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  statusGet,
} from "../../modules/billing/__tests__/invoice-pdf-status-fixtures.ts";
import { LoopbackS3Store } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";
import { DATABASE } from "../database.provider.ts";
import {
  clearAllPdfRateKeys,
  loopbackPdfEnv,
  traceAllDatabaseSql,
} from "./invoice-pdf-api-boot-fixtures.ts";

// Groups 3j, 6a, and 6b. Uses Redis DB 14.
const REDIS_URL = redisDbUrl(14);
const RENDERER = "d2-wiring-v1";
let redis: Redis;
let store: LoopbackS3Store;
let boot: InvoicePdfBoot;
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  store = new LoopbackS3Store();
  await store.start();
  await clearAllPdfRateKeys(redis);

  const composed = composeInvoicePdfs(loopbackPdfEnv(store, RENDERER));
  expect(composed).not.toBeNull();
  boot = composed!;
  h = await openDownloadHarness(boot.facets, { REDIS_URL });
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  store.reset();
  store.objects.clear();
  h.logs.length = 0;
  await clearAllPdfRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

// The job rows go after every test, not only before the next one: a queued job holds a slot of the global
// capacity counter, which the worker's database specs expect at zero when CI runs them after this suite.
afterEach(async () => {
  store.override = undefined;
  vi.restoreAllMocks();
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

afterAll(async () => {
  await clearAllPdfRateKeys(redis);
  await closeHarness(h);
  await boot?.release();
  await store?.stop();
  await redis?.quit();
});

describe("real routed app wiring through composeInvoicePdfs (Groups 3j, 6a–6c)", () => {
  it("proves database once in withNoTenant with no tenant reads and sends exactly one GetBucketVersioning (3j)", async () => {
    const db = h.app.get<Database>(DATABASE);
    const traced = await traceAllDatabaseSql(db, () => boot.prove(h.app));
    expect(traced.noTenantCalls).toBe(1);
    expect(traced.tenantCalls).toBe(0);
    expect(store.requests).toHaveLength(1);
    expect(store.requests[0]?.operation).toBe("GetBucketVersioning");
    expect(store.requests[0]?.principal).toBe("reader");
  });

  it("handles POST 202 pending, status 200 pending, download 409 pdf_pending, then seeded ready 200 with exact headers, bytes, audit and one GetObject (6a)", async () => {
    const post = await requestPost(h, requestUrl(invoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: freshKey(),
    });
    expect(post.statusCode).toBe(202);
    expect(post.json()["status"]).toBe("pending");

    const status = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()["status"]).toBe("pending");

    const pendingGet = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(pendingGet, 409, "pdf_pending");
    expect(store.requests).toHaveLength(0);

    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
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
    const sealed = await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain);
    store.objects.set(seeded.storageKey, {
      bytes: sealed.ciphertext,
      contentLength: sealed.storedLength,
      contentType: "application/octet-stream",
    });

    const since = new Date();
    const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectPdfDownloadHeaders(res, invoice.number, plain);
    const audits = await pdfOpenAuditsSince(h, C.clinicId, since);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor_user_id).toBe(C.admin.userId);
    expect(store.requests).toHaveLength(1);
    expect(store.requests[0]?.operation).toBe("GetObject");
    expect(store.requests[0]?.principal).toBe("reader");
    expect(store.requests[0]?.pathname).toBe(`/${store.bucket}/${seeded.storageKey}`);
  });

  it("keeps three separate limiter keys and answers unmarked 503 unknown when the limiter faults while unrelated clinic work succeeds (6b)", async () => {
    await requestPost(h, requestUrl(invoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: freshKey(),
    });
    await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, { cookie: C.admin.cookie });
    await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });

    const [statusKeys, requestKeys, downloadKeys] = await Promise.all([
      redis.keys("eyadex:rl:*invoice-pdf-status*"),
      redis.keys("eyadex:rl:*invoice-pdf-request*"),
      redis.keys("eyadex:rl:*invoice-pdf-download*"),
    ]);
    expect(statusKeys.length).toBeGreaterThan(0);
    expect(requestKeys.length).toBeGreaterThan(0);
    expect(downloadKeys.length).toBeGreaterThan(0);

    const limiter = h.app.get<AuthRateLimit>(AUTH_RATE_LIMIT).limiter;
    vi.spyOn(limiter, "check").mockRejectedValue(new Error("redis_fault_synthetic"));

    const faultStatus = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    const faultPost = await requestPost(h, requestUrl(invoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: freshKey(),
    });
    const faultGet = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    for (const res of [faultStatus, faultPost, faultGet]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()["code"]).toBe("unknown");
      expect(res.json()["details"]).toBeUndefined();
    }

    const me = await statusGet(h, "/v1/me", { cookie: C.admin.cookie });
    expect(me.statusCode).toBe(200);
  });
});

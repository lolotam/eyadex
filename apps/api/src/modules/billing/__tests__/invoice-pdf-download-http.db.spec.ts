import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ApiError, codeForStatus } from "../../../shared/errors.ts";
import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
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
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// P13 HTTP / P2-13 / P3-21: enabled GET contract, exact 3-key 409 envelopes, zero audit on 503, Range ignored.
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-http-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let invoice: { id: string; number: string };
let patientId: string;
const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();
const store = createDownloadObjects((key) => {
  const item = sealedByKey.get(key);
  if (!item) throw new Error("missing_object");
  return streamOf(item.ciphertext, item.storedLength);
});

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  h = await openDownloadHarness(
    { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
    { REDIS_URL },
  );
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  store.calls.length = 0;
  sealedByKey.clear();
  await clearDownloadRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

afterAll(async () => {
  await clearDownloadRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("invoice PDF download enabled HTTP contract (P13 HTTP / P2-13 / P3-21)", () => {
  it("keeps generic HTTP 409 as two_factor_busy and strips details on both PDF 409 codes (P3-21)", () => {
    expect(codeForStatus(409)).toBe("two_factor_busy");
    for (const code of ["pdf_pending", "pdf_request_required"] as const) {
      const err = new ApiError(code, { details: { leak: "nope" } });
      expect(Object.keys(err.toEnvelope()).sort()).toEqual(["code", "message_ar", "message_en"]);
    }
  });

  it("rejects malformed ids, queries, and bodies before charging the download rate limit", async () => {
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl("not-a-uuid"), { cookie: C.admin.cookie }),
      404,
      "not_found",
    );
    const withQuery = await downloadGet(h, `${downloadUrl(invoice.id)}?x=canary`, {
      cookie: C.admin.cookie,
    });
    expectRefusalNoDocument(withQuery, 400, "validation");
    expect(withQuery.body).not.toContain("canary");

    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), {
        cookie: C.admin.cookie,
        headers: { "content-length": "2" },
        payload: "{}",
      }),
      400,
      "validation",
    );
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), {
        cookie: C.admin.cookie,
        headers: { "transfer-encoding": "chunked" },
      }),
      400,
      "validation",
    );
    expect(await redis.keys("eyadex:rl:*invoice-pdf-download*")).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  it.each(["queued", "running", "retry_wait"] as const)(
    "answers 409 pdf_pending with exact 3-key envelope for %s and zero GET",
    async (status) => {
      const since = new Date();
      const gen = await readGeneration(h.owner, RENDERER, {
        clinicId: C.clinicId,
        branchId: C.branchD,
        patientId,
        invoiceId: invoice.id,
      });
      await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        status,
      });
      const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(res, 409, "pdf_pending");
      expect(Object.keys(res.json()).sort()).toEqual(["code", "message_ar", "message_en"]);
      expect(store.calls).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    },
  );

  it.each([
    ["missing", null],
    ["superseded", "superseded"],
    ["expired", "expired"],
    ["cancelled", "cancelled"],
  ] as const)(
    "answers 409 pdf_request_required with exact 3-key envelope for %s and zero GET",
    async (_label, status) => {
      const since = new Date();
      if (status !== null) {
        const gen = await readGeneration(h.owner, RENDERER, {
          clinicId: C.clinicId,
          branchId: C.branchD,
          patientId,
          invoiceId: invoice.id,
        });
        await seedJob(h.owner, {
          clinicId: C.clinicId,
          invoiceId: invoice.id,
          version: gen.version,
          revision: gen.revision,
          status,
        });
      }
      const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(res, 409, "pdf_request_required");
      expect(Object.keys(res.json()).sort()).toEqual(["code", "message_ar", "message_en"]);
      expect(store.calls).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    },
  );

  it("answers 503 pdf_render_failed for terminal failed and corrupt live ready with zero audit (P2-13)", async () => {
    const since = new Date();
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      status: "failed",
    });
    const failed = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(failed, 503, "pdf_render_failed");
    expect(failed.json()["details"]).toBeUndefined();
    expect(store.calls).toEqual([]);

    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      writerStopped: false,
    });
    const corrupt = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(corrupt, 503, "pdf_render_failed");
    expect(corrupt.json()["details"]).toBeUndefined();
    expect(store.calls).toEqual([]);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("lowercases an upper-case UUID, ignores Range and conditionals, and returns the whole 200 PDF", async () => {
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
    const res = await downloadGet(h, downloadUrl(invoice.id.toUpperCase()), {
      cookie: C.admin.cookie,
      headers: {
        range: "bytes=0-10",
        "if-none-match": '"stale-etag"',
        "if-modified-since": "Wed, 01 Jan 2025 00:00:00 GMT",
      },
    });
    expectPdfDownloadHeaders(res, invoice.number, plain);
  });
});

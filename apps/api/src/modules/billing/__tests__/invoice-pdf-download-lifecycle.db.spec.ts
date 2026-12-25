import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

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
  createDeferred,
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
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P20 / P2-11: object failure reread, concurrency busy/2 + reuse (honoring signal, try/finally), canary-free logs.
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-lifecycle-v1";
const CANARY = "C2_SECRET_CANARY_TOKEN_987654";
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

describe("invoice PDF download lifecycle and concurrency (P20 / P2-11)", () => {
  let h: Harness;
  let C: FinanceClinic;
  let patientId: string;
  let invoice: { id: string; number: string };
  let gates: Array<ReturnType<typeof createDeferred<void>>> = [];
  let entries: Array<ReturnType<typeof createDeferred<void>>> = [];
  let failWith: Error | null = null;
  const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

  const store = createDownloadObjects(async (key, signal, index) => {
    entries[index]?.resolve();
    const g = gates[index];
    if (g !== undefined) {
      const onAbort = () => g.resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await g.promise;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    signal.throwIfAborted();
    if (failWith !== null) throw failWith;
    const item = sealedByKey.get(key);
    if (!item) throw new Error(`missing_object_${CANARY}`);
    return streamOf(item.ciphertext, item.storedLength);
  });

  beforeAll(async () => {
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
    gates = [];
    entries = [];
    failWith = null;
    store.calls.length = 0;
    sealedByKey.clear();
    h.logs.length = 0;
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  });

  afterAll(() => closeHarness(h));

  const seed = async () => {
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
    return { gen, seeded, plain };
  };

  it("answers unmarked 503 pdf_render_failed on object failure without leaking canary or writing audit", async () => {
    const since = new Date();
    await seed();
    failWith = new Error(`storage_boom_${CANARY}`);
    const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(res, 503, "pdf_render_failed");
    expect(res.json()["details"]).toBeUndefined();
    expect(res.body).not.toContain(CANARY);
    expect(h.logs.join("\n")).not.toContain(CANARY);
    expect(store.calls).toHaveLength(1);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("allows two concurrent reads, refuses third with 503 pdf_busy Retry-After: 2, then reuses slot (P2-11)", async () => {
    const { plain } = await seed();
    entries = [createDeferred(), createDeferred()];
    gates = [createDeferred(), createDeferred()];
    const first = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    const second = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(
        Promise.all([entries[0]!.promise, entries[1]!.promise]),
        "two concurrent objects.get calls",
      );
      const sinceBusy = new Date();
      const third = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(third, 503, "pdf_busy", { expectNoRetryAfter: false });
      expect(third.headers["retry-after"]).toBe("2");
      expect(store.calls).toHaveLength(2);
      expect(await pdfOpenAuditsSince(h, C.clinicId, sinceBusy)).toEqual([]);

      gates[0]!.resolve();
      expectPdfDownloadHeaders(await first, invoice.number, plain);
      const fourth = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectPdfDownloadHeaders(fourth, invoice.number, plain);
    } finally {
      gates[0]!.resolve();
      gates[1]!.resolve();
    }
    expectPdfDownloadHeaders(await second, invoice.number, plain);
  });

  it("does not leak invoice numbers, storage keys, or patient ids in logs on success or failure", async () => {
    const { seeded, plain } = await seed();
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      invoice.number,
      plain,
    );
    const joined = h.logs.join("\n");
    expect(joined).not.toContain(invoice.number);
    expect(joined).not.toContain(seeded.storageKey);
    expect(joined).not.toContain(patientId);
    expect(joined).not.toContain(CANARY);
  });
});

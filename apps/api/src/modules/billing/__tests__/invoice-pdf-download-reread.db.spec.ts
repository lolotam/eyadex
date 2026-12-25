import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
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
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import { traceTenantSql } from "./invoice-pdf-request-fixtures.ts";
import {
  bumpInvoiceVersion,
  insertDraftVisit,
  shiftBundleExpiry,
  supersedeJob,
} from "./invoice-pdf-download-seeds.ts";
import { deleteRolePermissions } from "./invoice-pdf-download-access-seeds.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// B7, B8, P1-5, P2-1: own permission loss during read, connected object-failure reread with exact SQL count (Redis DB 10).
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-reread-v1";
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

describe("invoice PDF download permission loss and object-failure reread (B7 / B8 / P1-5 / P2-1)", () => {
  let h: Harness;
  let C: FinanceClinic;
  let invalidate: AuthorizationInvalidator;
  let patientId: string;
  let invoice: { id: string; number: string };
  let gate: ReturnType<typeof createDeferred<void>> | null = null;
  let entered: ReturnType<typeof createDeferred<void>> | null = null;
  let failObject = false;
  const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

  const store = createDownloadObjects(async (key) => {
    entered?.resolve();
    if (gate !== null) await gate.promise;
    if (failObject) throw new Error("synthetic_object_failure");
    const item = sealedByKey.get(key);
    if (!item) throw new Error("missing_object");
    return streamOf(item.ciphertext, item.storedLength);
  });

  beforeAll(async () => {
    h = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    C = await financeClinic(h, invalidate);
    await setPrefixes(h, C);
    patientId = await patientIn(h, C, C.branchD);
    invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
  });

  beforeEach(async () => {
    gate = null;
    entered = null;
    failObject = false;
    store.calls.length = 0;
    sealedByKey.clear();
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

  it("answers 403 forbidden when an own viewer with a real visit loses view:invoices:own during paused read (B7 / P1-5)", async () => {
    const since = new Date();
    const roleId = await customRole(h, C.clinicId, ["view:invoices:own"]);
    const viewer = await memberOn(h, C.admin, roleId, { allBranches: true });
    // P1-5: give the viewer a real visit so pass 1 succeeds and reaches objects.get.
    await insertDraftVisit(h.owner, C.clinicId, C.branchD, patientId, viewer.memberId);
    await invalidate.clinicChanged(C.clinicId);
    await seed();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: viewer.cookie });
    try {
      await waitFor(entered.promise, "objects.get during own permission loss");
      await deleteRolePermissions(h.owner, C.clinicId, roleId);
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pending, 403, "forbidden");
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("rereads exactly once with zero FOR SHARE on connected object failure (B8 / P2-1)", async () => {
    failObject = true;

    // (d) Nothing changed -> unmarked 503 pdf_render_failed; exactly 2 job reads, zero FOR SHARE.
    const { gen, seeded } = await seed();
    const sinceD = new Date();
    const { result: unchangedRes, queries: unchangedQueries } = await traceTenantSql(h, () =>
      downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
    );
    expectRefusalNoDocument(unchangedRes, 503, "pdf_render_failed");
    expect(unchangedRes.json()["details"]).toBeUndefined();
    expect(store.calls).toHaveLength(1);
    const jobReads = unchangedQueries.filter((q) => /\bFROM\b[\s\S]*\binvoice_pdf_jobs\b/i.test(q));
    expect(jobReads).toHaveLength(2);
    expect(unchangedQueries.some((q) => /\bFOR\s+SHARE\b/i.test(q))).toBe(false);
    expect(await pdfOpenAuditsSince(h, C.clinicId, sinceD)).toEqual([]);

    // (c) Job expired during failed GET (lawful shiftBundleExpiry) -> 409 pdf_request_required.
    store.calls.length = 0;
    const sinceC = new Date();
    entered = createDeferred();
    gate = createDeferred();
    const pendingExpired = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get before expiry on failure reread");
      await shiftBundleExpiry(h.owner, C.clinicId, seeded.jobId, seeded.artifactId, -90_000);
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pendingExpired, 409, "pdf_request_required");
    expect(store.calls).toHaveLength(1);
    expect(await pdfOpenAuditsSince(h, C.clinicId, sinceC)).toEqual([]);

    // (b) Queued replacement job exists while object fails -> 409 pdf_request_required (never pdf_pending or 503).
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const queuedBundle = await seed();
    store.calls.length = 0;
    const sinceQ = new Date();
    entered = createDeferred();
    gate = createDeferred();
    const pendingQ = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get before queued replacement on failure reread");
      await supersedeJob(h.owner, C.clinicId, queuedBundle.seeded.jobId);
      await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        status: "queued",
      });
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pendingQ, 409, "pdf_request_required");
    expect(store.calls).toHaveLength(1);
    expect(await pdfOpenAuditsSince(h, C.clinicId, sinceQ)).toEqual([]);

    // (b2) Ready replacement job exists while object fails -> 409 pdf_request_required (never 503).
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const firstBundle = await seed();
    store.calls.length = 0;
    const sinceRep = new Date();
    entered = createDeferred();
    gate = createDeferred();
    const pendingRep = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get before ready replacement on failure reread");
      await supersedeJob(h.owner, C.clinicId, firstBundle.seeded.jobId);
      await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
      });
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pendingRep, 409, "pdf_request_required");
    expect(store.calls).toHaveLength(1);
    expect(await pdfOpenAuditsSince(h, C.clinicId, sinceRep)).toEqual([]);

    // (a) Invoice version advanced while object fails -> 412 version_conflict (P3-23).
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    await seed();
    store.calls.length = 0;
    const sinceB = new Date();
    entered = createDeferred();
    gate = createDeferred();
    const pendingVersion = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get before version bump on failure reread");
      await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, 1);
    } finally {
      gate.resolve();
    }
    try {
      expectRefusalNoDocument(await pendingVersion, 412, "version_conflict");
      expect(store.calls).toHaveLength(1);
      expect(await pdfOpenAuditsSince(h, C.clinicId, sinceB)).toEqual([]);
    } finally {
      await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, -1);
    }
  });
});

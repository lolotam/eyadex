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
  expectRefusalNoDocument,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
  waitFor,
} from "./invoice-pdf-download-fixtures.ts";
import {
  setArtifactState,
  setInvoiceNumber,
  shiftBundleExpiry,
  supersedeJob,
} from "./invoice-pdf-download-seeds.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// P19 / P1-8: races on expiry, supersession, replacement, NUMBER.test (set BEFORE GET), cleanup state (Redis DB 12).
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-race-v1";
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

describe("invoice PDF download races and overlap rules (P19 / P1-8)", () => {
  let h: Harness;
  let C: FinanceClinic;
  let patientId: string;
  let invoice: { id: string; number: string };
  let gate: ReturnType<typeof createDeferred<void>> | null = null;
  let entered: ReturnType<typeof createDeferred<void>> | null = null;
  const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

  const store = createDownloadObjects(async (key) => {
    entered?.resolve();
    if (gate !== null) await gate.promise;
    const item = sealedByKey.get(key);
    if (!item) throw new Error("missing_object");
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
    gate = null;
    entered = null;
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

  it("answers 409 pdf_request_required when the original job is superseded during GET", async () => {
    const since = new Date();
    const { gen, seeded } = await seed();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during supersession");
      await supersedeJob(h.owner, C.clinicId, seeded.jobId);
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
    expectRefusalNoDocument(await pending, 409, "pdf_request_required");
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("answers 409 pdf_request_required when the original job expires lawfully during GET", async () => {
    const since = new Date();
    const { seeded } = await seed();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during expiry");
      await shiftBundleExpiry(h.owner, C.clinicId, seeded.jobId, seeded.artifactId, -90_000);
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pending, 409, "pdf_request_required");
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("never switches to a valid replacement job created during GET (409 pdf_request_required)", async () => {
    const since = new Date();
    const { gen, seeded } = await seed();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during replacement");
      await supersedeJob(h.owner, C.clinicId, seeded.jobId);
      const replacement = await seedDownloadBundle(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        version: gen.version,
        revision: gen.revision,
        byteLength: 512,
      });
      sealedByKey.set(
        replacement.storageKey,
        await buildHarnessSealedPdf(
          C.clinicId,
          replacement.jobId,
          replacement.uploadId,
          makePdfBytes(512),
        ),
      );
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pending, 409, "pdf_request_required");
    expect(store.calls).toHaveLength(1);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("answers 503 pdf_render_failed when an unsafe invoice number is set BEFORE GET (P1-8)", async () => {
    const since = new Date();
    await seed();
    await setInvoiceNumber(h.owner, C.clinicId, invoice.id, 'SLMD-2026-1"\r\nX');
    try {
      const res = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      expectRefusalNoDocument(res, 503, "pdf_render_failed");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await setInvoiceNumber(h.owner, C.clinicId, invoice.id, invoice.number);
    }
  });

  it("answers 503 pdf_render_failed when invoice number changes during paused GET", async () => {
    const since = new Date();
    await seed();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during number change");
      await setInvoiceNumber(h.owner, C.clinicId, invoice.id, "SLMD-2026-999999");
    } finally {
      gate.resolve();
    }
    try {
      expectRefusalNoDocument(await pending, 503, "pdf_render_failed");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await setInvoiceNumber(h.owner, C.clinicId, invoice.id, invoice.number);
    }
  });

  it("answers 503 pdf_render_failed when artifact moves to deleting during GET", async () => {
    const since = new Date();
    const { seeded } = await seed();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during artifact cleanup");
      await setArtifactState(h.owner, C.clinicId, seeded.artifactId, "deleting");
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pending, 503, "pdf_render_failed");
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });
});

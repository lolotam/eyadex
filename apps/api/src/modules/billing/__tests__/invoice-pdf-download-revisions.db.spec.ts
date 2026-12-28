import { invoicePdfModel } from "@eyadex/invoice-pdf";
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
import {
  bumpInvoiceVersion,
  bumpTrackedRevision,
  voidInvoiceDirectly,
} from "./invoice-pdf-download-seeds.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P17 / P2-14: edit/void/patient/clinic/branch/renderer before and during read; void bytes from invoicePdfModel.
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

describe("invoice PDF download revisions and void delivery (P17 / P2-14)", () => {
  let h: Harness;
  let C: FinanceClinic;
  let patientId: string;
  let invoice: { id: string; number: string };
  let rendererRev = "c2-rev-v1";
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

  const runtime = {
    get rendererRevision() {
      return rendererRev;
    },
    objects: store.objects,
  };

  beforeAll(async () => {
    h = await openDownloadHarness({ invoicePdfDownload: runtime }, { REDIS_URL });
    const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    C = await financeClinic(h, inv);
    await setPrefixes(h, C);
    patientId = await patientIn(h, C, C.branchD);
    invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
  });

  beforeEach(async () => {
    rendererRev = "c2-rev-v1";
    gate = null;
    entered = null;
    store.calls.length = 0;
    sealedByKey.clear();
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  });

  afterAll(() => closeHarness(h));

  const seedCurrent = async (targetInvoiceId = invoice.id, plain = makePdfBytes(512)) => {
    const gen = await readGeneration(h.owner, rendererRev, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: targetInvoiceId,
    });
    const seeded = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: targetInvoiceId,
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

  it("refuses an old-only bundle after an edit (version bump) BEFORE read with zero GET (P2-14)", async () => {
    const since = new Date();
    await seedCurrent();
    await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, 1);
    try {
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        409,
        "pdf_request_required",
      );
      expect(store.calls).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, -1);
    }
  });

  it.each([
    ["patient", () => bumpTrackedRevision(h.owner, "patient", { clinicId: C.clinicId, patientId })],
    ["clinic", () => bumpTrackedRevision(h.owner, "clinic", { clinicId: C.clinicId })],
    [
      "branch",
      () => bumpTrackedRevision(h.owner, "branch", { clinicId: C.clinicId, branchId: C.branchD }),
    ],
    [
      "renderer",
      async () => {
        rendererRev = "c2-rev-v2";
      },
    ],
  ] as const)(
    "refuses old-only generation after %s change BEFORE read with 409 pdf_request_required and zero GET",
    async (_kind, mutate) => {
      const since = new Date();
      await seedCurrent();
      await mutate();
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        409,
        "pdf_request_required",
      );
      expect(store.calls).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    },
  );

  it("answers 412 version_conflict when invoice version advances during paused GET", async () => {
    const since = new Date();
    await seedCurrent();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during version advance");
      await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, 1);
    } finally {
      gate.resolve();
    }
    try {
      expectRefusalNoDocument(await pending, 412, "version_conflict");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, -1);
    }
  });

  it("answers 412 on void during paused GET and then accepts void bytes derived from invoicePdfModel (P2-14)", async () => {
    const target = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
    const since = new Date();
    await seedCurrent(target.id);
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(target.id), { cookie: C.admin.cookie });
    try {
      await waitFor(entered.promise, "objects.get during void");
      await voidInvoiceDirectly(h.owner, C.clinicId, target.id, "synthetic void during read");
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pending, 412, "version_conflict");
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);

    store.calls.length = 0;
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(target.id), { cookie: C.admin.cookie }),
      409,
      "pdf_request_required",
    );
    expect(store.calls).toEqual([]);

    const invRes = await downloadGet(h, `/v1/invoices/${target.id}`, { cookie: C.admin.cookie });
    const realInvoice = (invRes.json() as { invoice: Parameters<typeof invoicePdfModel>[0] })
      .invoice;
    const model = invoicePdfModel(
      realInvoice,
      {
        clinicAr: "عيادة تجريبية",
        clinicEn: "Synthetic Clinic",
        address: null,
        phone: null,
        commercialRegNo: null,
        timezone: "Asia/Kuwait",
      },
      "Synthetic Patient",
    );
    const voidPlain = Buffer.from(
      `%PDF-1.7\n${JSON.stringify({ statusAr: model.statusAr, statusEn: model.statusEn, voidReason: model.voidReason, voidDateAr: model.voidDateAr, voidDateEn: model.voidDateEn })}\n`,
      "utf8",
    );
    await seedCurrent(target.id, voidPlain);
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(target.id), { cookie: C.admin.cookie }),
      target.number,
      voidPlain,
    );
  });

  it.each([
    ["patient", () => bumpTrackedRevision(h.owner, "patient", { clinicId: C.clinicId, patientId })],
    ["clinic", () => bumpTrackedRevision(h.owner, "clinic", { clinicId: C.clinicId })],
    [
      "branch",
      () => bumpTrackedRevision(h.owner, "branch", { clinicId: C.clinicId, branchId: C.branchD }),
    ],
    [
      "renderer",
      async () => {
        rendererRev = "c2-rev-v2";
      },
    ],
  ] as const)(
    "answers 409 pdf_request_required when %s revision changes during paused GET",
    async (_kind, mutate) => {
      const since = new Date();
      await seedCurrent();
      entered = createDeferred();
      gate = createDeferred();
      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
      try {
        await waitFor(entered.promise, "objects.get during revision mutation");
        await mutate();
      } finally {
        gate.resolve();
      }
      expectRefusalNoDocument(await pending, 409, "pdf_request_required");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    },
  );
});

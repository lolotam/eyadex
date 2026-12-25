import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  closeHarness,
  PLATFORM,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn, setModule } from "../../medical/__tests__/medical-fixtures.ts";
import { platformStaff } from "../../platform/__tests__/platform-staff.ts";
import {
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import { setBranchActive, setMembershipRole } from "./invoice-pdf-download-access-seeds.ts";
import {
  buildHarnessSealedPdf,
  clearDownloadRateKeys,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectPdfDownloadHeaders,
  expectRefusalNoDocument,
  listDownloadRateKeys,
  makePdfBytes,
  openDownloadHarness,
  pdfOpenAuditsSince,
  seedDownloadBundle,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { insertDraftVisit } from "./invoice-pdf-download-seeds.ts";
import { readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P16 / P1-6 / P1-9: warm stale-cache test (proving guard passed via limiter key), audit identities, reach.
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-access-v1";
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

describe("invoice PDF download access and audit (P16 / P1-6 / P1-9)", () => {
  let h: Harness;
  let C: FinanceClinic;
  let otherC: FinanceClinic;
  let invalidate: AuthorizationInvalidator;
  let invoiceD: { id: string; number: string };
  let invoiceR: { id: string; number: string };
  let invoiceCancelled: { id: string; number: string };
  let foreignInvoice: { id: string; number: string };
  let allBranches: Awaited<ReturnType<typeof memberOn>>;
  let branchAndOwn: Awaited<ReturnType<typeof memberOn>>;
  let ownDoctor: { readonly cookie: string; readonly userId: string; readonly memberId: string };
  let ownVisitDoctor: Awaited<ReturnType<typeof memberOn>>;
  let staffCookie: string;
  const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();
  const store = createDownloadObjects((key) => {
    const item = sealedByKey.get(key);
    if (!item) throw new Error("missing_object");
    return streamOf(item.ciphertext, item.storedLength);
  });

  const seedReady = async (invoiceId: string, branchId: string, patientId: string) => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId,
      patientId,
      invoiceId,
    });
    const plain = makePdfBytes(768);
    const seeded = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId,
      version: gen.version,
      revision: gen.revision,
      byteLength: plain.byteLength,
    });
    sealedByKey.set(
      seeded.storageKey,
      await buildHarnessSealedPdf(C.clinicId, seeded.jobId, seeded.uploadId, plain),
    );
    return { plain, ...seeded };
  };

  let readyD: { plain: Buffer; storageKey: string };
  let readyR: { plain: Buffer; storageKey: string };

  beforeAll(async () => {
    h = await openDownloadHarness(
      { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
      { REDIS_URL },
    );
    invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    C = await financeClinic(h, invalidate);
    otherC = await financeClinic(h, invalidate);
    await setPrefixes(h, C);
    await setPrefixes(h, otherC);

    const pD = await patientIn(h, C, C.branchD);
    const pR = await patientIn(h, C, C.branchR);
    const pCancelled = await patientIn(h, C, C.branchD);
    const pForeign = await patientIn(h, otherC, otherC.branchD);
    invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
    invoiceR = await manualInvoice(h, C.admin.cookie, pR, C.branchR);
    foreignInvoice = await manualInvoice(h, otherC.admin.cookie, pForeign, otherC.branchD);
    await serviceAppointment(h, C, pD, "09:00", "arrived");
    await serviceAppointment(h, C, pCancelled, "10:00", "cancelled");
    invoiceCancelled = await manualInvoice(h, C.admin.cookie, pCancelled, C.branchD);

    ownDoctor = C.doctor;
    allBranches = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:branch"]),
      { allBranches: true },
    );
    branchAndOwn = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:branch", "view:invoices:own"]),
      { allBranches: false, branchIds: [C.branchR] },
    );
    ownVisitDoctor = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:own"]),
      { allBranches: false, branchIds: [C.branchR] },
    );
    await insertDraftVisit(h.owner, C.clinicId, C.branchD, pD, branchAndOwn.memberId);
    await insertDraftVisit(h.owner, C.clinicId, C.branchD, pD, ownVisitDoctor.memberId);
    staffCookie = (await platformStaff(h)).cookie;
    readyD = await seedReady(invoiceD.id, C.branchD, pD);
    readyR = await seedReady(invoiceR.id, C.branchR, pR);
    await seedReady(invoiceCancelled.id, C.branchD, pCancelled);
    await invalidate.clinicChanged(C.clinicId);
  });

  beforeEach(() => {
    store.calls.length = 0;
  });

  afterAll(() => closeHarness(h));

  it("delivers two exact buffers with distinct audit ids, viewer actor_user_id, and invoice branch_id (P1-9)", async () => {
    const since = new Date();
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: allBranches.cookie }),
      invoiceD.number,
      readyD.plain,
    );
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: allBranches.cookie }),
      invoiceD.number,
      readyD.plain,
    );
    expect(store.calls).toHaveLength(2);
    const rows = await pdfOpenAuditsSince(h, C.clinicId, since);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    for (const row of rows) {
      expect(row.category).toBe("patient_access");
      expect(row.entity_id).toBe(invoiceD.id);
      expect(row.actor_user_id).toBe(allBranches.userId);
      expect(row.branch_id).toBe(C.branchD);
      expect(row.details["before"]).toBeNull();
      expect(row.details["after"]).toBeNull();
      expect(row.details["via"]).toBeUndefined();
    }
  });

  it("enforces clinic, branch, own-appointment, cross-branch own visit, and mixed branch+own reach (P1-9)", async () => {
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoiceR.id), { cookie: C.desk.cookie }),
      invoiceR.number,
      readyR.plain,
    );
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: ownDoctor.cookie }),
      invoiceD.number,
      readyD.plain,
    );
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: ownVisitDoctor.cookie }),
      invoiceD.number,
      readyD.plain,
    );

    const beforeDenied = store.calls.length;
    const since = new Date();
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: C.desk.cookie }),
      404,
      "not_found",
    );
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: branchAndOwn.cookie }),
      404,
      "not_found",
    );
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoiceCancelled.id), { cookie: ownDoctor.cookie }),
      404,
      "not_found",
    );
    expect(store.calls).toHaveLength(beforeDenied);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  it("denies a warm-cached member after un-invalidated DB role revocation (pass 1 fresh read, P1-6)", async () => {
    // Warm Redis cache with one allowed 200 download first.
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoiceR.id), { cookie: C.desk.cookie }),
      invoiceR.number,
      readyR.plain,
    );
    await clearDownloadRateKeys(redis);
    store.calls.length = 0;

    const [orig] = await h.owner<{ role_id: string }[]>`
      SELECT role_id FROM memberships WHERE clinic_id = ${C.clinicId} AND id = ${C.desk.memberId}`;
    const emptyRole = await customRole(h, C.clinicId, []);
    const since = new Date();
    // Change DB directly WITHOUT calling invalidate.clinicChanged.
    await setMembershipRole(h.owner, C.clinicId, C.desk.memberId, emptyRole);
    try {
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoiceR.id), { cookie: C.desk.cookie }),
        403,
        "forbidden",
      );
      // Proof the guard passed on the stale cache and pass 1 refused: limiter key exists & zero GET.
      expect((await listDownloadRateKeys(redis)).length).toBeGreaterThan(0);
      expect(store.calls).toEqual([]);
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      await setMembershipRole(h.owner, C.clinicId, C.desk.memberId, orig!.role_id);
      await invalidate.clinicChanged(C.clinicId);
    }
  });

  it("denies inactive assigned branch, real foreign clinic invoice, platform host, unauth, missing key, and finance off", async () => {
    const since = new Date();
    await setBranchActive(h.owner, C.clinicId, C.branchR, false);
    await invalidate.clinicChanged(C.clinicId);
    try {
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoiceR.id), { cookie: C.desk.cookie }),
        404,
        "not_found",
      );
    } finally {
      await setBranchActive(h.owner, C.clinicId, C.branchR, true);
      await invalidate.clinicChanged(C.clinicId);
    }
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(foreignInvoice.id), { cookie: C.admin.cookie }),
      404,
      "not_found",
    );
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: staffCookie, host: PLATFORM }),
      404,
      "not_found",
    );
    expectRefusalNoDocument(await downloadGet(h, downloadUrl(invoiceD.id)), 401, "unauthorized");
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoiceD.id), { cookie: C.priceReader.cookie }),
      403,
      "forbidden",
    );
    await setModule(h, invalidate, C.clinicId, "finance", false);
    try {
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoiceD.id), { cookie: C.admin.cookie }),
        403,
        "module_disabled",
      );
    } finally {
      await setModule(h, invalidate, C.clinicId, "finance", true);
    }
    expect(store.calls).toEqual([]);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });
});

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn, setModule } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  deleteMembershipBranch,
  setClinicExpiresAt,
  setClinicStatus,
  setMembershipStatus,
  setRoleActive,
} from "./invoice-pdf-download-access-seeds.ts";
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
  bumpInvoiceVersion,
  cancelAppointment,
  shiftBundleExpiry,
} from "./invoice-pdf-download-seeds.ts";
import { openAsyncOwner, waitForBlockedByPid } from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, readGeneration, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P18 / P1-9: revocations in objects.get, own relationship loss, AND post-pass-2-authorize lock wait (Redis DB 10).
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-revoke-v1";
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

describe("invoice PDF download mid-flight revocation (P18 / P1-9)", () => {
  let h: Harness;
  let C: FinanceClinic;
  let invalidate: AuthorizationInvalidator;
  let patientId: string;
  let invoice: { id: string; number: string };
  let seeded: Awaited<ReturnType<typeof seedDownloadBundle>>;
  let gate: ReturnType<typeof createDeferred<void>> | null = null;
  let entered: ReturnType<typeof createDeferred<void>> | null = null;
  let failObject = false;
  const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

  const store = createDownloadObjects(async (key) => {
    entered?.resolve();
    if (gate !== null) await gate.promise;
    if (failObject) throw new Error("synthetic_store_failure");
    const item = sealedByKey.get(key);
    if (!item) throw new Error("missing_object");
    return streamOf(item.ciphertext, item.storedLength);
  });

  const reseed = async (targetInv = invoice.id, targetPatient = patientId) => {
    await clearInvoiceJobs(h.owner, C.clinicId, targetInv);
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId: targetPatient,
      invoiceId: targetInv,
    });
    const plain = makePdfBytes(512);
    const s = await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: targetInv,
      version: gen.version,
      revision: gen.revision,
      byteLength: plain.byteLength,
    });
    sealedByKey.set(
      s.storageKey,
      await buildHarnessSealedPdf(C.clinicId, s.jobId, s.uploadId, plain),
    );
    if (targetInv === invoice.id) seeded = s;
    return s;
  };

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
    await reseed();
  });

  afterAll(() => closeHarness(h));

  const freshViewer = async (keys: readonly string[], branchIds: readonly string[]) => {
    const roleId = await customRole(h, C.clinicId, [...keys]);
    const member = await memberOn(
      h,
      C.admin,
      roleId,
      branchIds.length === 0 ? { allBranches: true } : { allBranches: false, branchIds },
    );
    await invalidate.clinicChanged(C.clinicId);
    return { ...member, roleId };
  };

  it("answers 401 account_disabled when membership is deactivated during pass 2 lock wait (P1-9)", async () => {
    const viewer = await freshViewer(["view:invoices:clinic"], []);
    const blocker = openAsyncOwner();
    const probe = openAsyncOwner();
    const release = createDeferred<void>();
    const locked = createDeferred<number>();
    const since = new Date();
    let blockingTx: Promise<void> | undefined;
    try {
      blockingTx = blocker.begin(async (tx) => {
        const [p] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx`SELECT id FROM invoice_pdf_artifacts
          WHERE clinic_id = ${C.clinicId} AND id = ${seeded.artifactId} FOR UPDATE`;
        locked.resolve(p!.pid);
        await release.promise;
      });
      const blockerPid = await locked.promise;
      const pending = downloadGet(h, downloadUrl(invoice.id), { cookie: viewer.cookie });
      await waitForBlockedByPid(probe, blockerPid, 5_000);
      await setMembershipStatus(h.owner, C.clinicId, viewer.memberId, "deactivated");
      release.resolve();
      await blockingTx;
      expectRefusalNoDocument(await pending, 401, "account_disabled");
      expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
    } finally {
      release.resolve();
      await blockingTx?.catch(() => undefined);
      await blocker.end({ timeout: 2 });
      await probe.end({ timeout: 2 });
    }
  });

  it("answers 404 when own appointment is cancelled during paused GET (P1-9)", async () => {
    const p = await patientIn(h, C, C.branchD);
    const inv = await manualInvoice(h, C.admin.cookie, p, C.branchD);
    const aptId = await serviceAppointment(h, C, p, "11:00", "arrived");
    await reseed(inv.id, p);
    const since = new Date();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(inv.id), { cookie: C.doctor.cookie });
    try {
      await waitFor(entered.promise, "objects.get during own appointment cancel");
      await cancelAppointment(h.owner, C.clinicId, aptId);
    } finally {
      gate.resolve();
    }
    expectRefusalNoDocument(await pending, 404, "not_found");
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });

  const pauseGet = async (
    invId: string,
    cookie: string,
    label: string,
    mutate: () => Promise<void>,
  ) => {
    const since = new Date();
    entered = createDeferred();
    gate = createDeferred();
    const pending = downloadGet(h, downloadUrl(invId), { cookie });
    try {
      await waitFor(entered.promise, label);
      await mutate();
    } finally {
      gate.resolve();
    }
    return { res: await pending, since };
  };

  it("answers 403/404 for deactivated role and revoked branch, and lets denial beat 412/409", async () => {
    const v1 = await freshViewer(["view:invoices:clinic"], []);
    const r1 = await pauseGet(invoice.id, v1.cookie, "role deactivation", () =>
      setRoleActive(h.owner, C.clinicId, v1.roleId, false),
    );
    expectRefusalNoDocument(r1.res, 403, "forbidden");
    expect(await pdfOpenAuditsSince(h, C.clinicId, r1.since)).toEqual([]);

    const v2 = await freshViewer(["view:invoices:branch"], [C.branchD]);
    const r2 = await pauseGet(invoice.id, v2.cookie, "branch revocation", () =>
      deleteMembershipBranch(h.owner, C.clinicId, v2.memberId, C.branchD),
    );
    expectRefusalNoDocument(r2.res, 404, "not_found");
    expect(await pdfOpenAuditsSince(h, C.clinicId, r2.since)).toEqual([]);

    for (const objectFails of [false, true]) {
      failObject = objectFails;
      const v3 = await freshViewer(["view:invoices:clinic"], []);
      const since3 = new Date();
      entered = createDeferred();
      gate = createDeferred();
      const p3 = downloadGet(h, downloadUrl(invoice.id), { cookie: v3.cookie });
      try {
        await waitFor(entered.promise, "objects.get during combined denial + version + expiry");
        await setMembershipStatus(h.owner, C.clinicId, v3.memberId, "deactivated");
        await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, 1);
        await shiftBundleExpiry(h.owner, C.clinicId, seeded.jobId, seeded.artifactId, -90_000);
      } finally {
        gate.resolve();
      }
      try {
        expectRefusalNoDocument(await p3, 401, "account_disabled");
        expect(await pdfOpenAuditsSince(h, C.clinicId, since3)).toEqual([]);
      } finally {
        await bumpInvoiceVersion(h.owner, C.clinicId, invoice.id, -1);
      }
      await reseed();
    }
  });

  it("answers 403 module_disabled and 403 subscription_blocked when turned off/suspended/expired during GET", async () => {
    const run = async (
      label: string,
      code: string,
      mutate: () => Promise<void>,
      restore: () => Promise<void>,
    ) => {
      const r = await pauseGet(invoice.id, C.admin.cookie, label, mutate);
      try {
        expectRefusalNoDocument(r.res, 403, code);
        expect(await pdfOpenAuditsSince(h, C.clinicId, r.since)).toEqual([]);
      } finally {
        await restore();
      }
    };
    await run(
      "finance off",
      "module_disabled",
      () => setModule(h, invalidate, C.clinicId, "finance", false),
      () => setModule(h, invalidate, C.clinicId, "finance", true),
    );
    await run(
      "clinic suspended",
      "subscription_blocked",
      () => setClinicStatus(h.owner, C.clinicId, "suspended"),
      () => setClinicStatus(h.owner, C.clinicId, "active"),
    );
    await run(
      "clinic expired",
      "subscription_blocked",
      () =>
        setClinicExpiresAt(h.owner, C.clinicId, "clock_timestamp() - interval '1 second'", false),
      () => setClinicExpiresAt(h.owner, C.clinicId, "clock_timestamp() + interval '30 days'", true),
    );
  });
});

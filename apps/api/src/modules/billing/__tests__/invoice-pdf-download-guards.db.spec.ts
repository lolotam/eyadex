import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  APP,
  closeHarness,
  createUser,
  password,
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
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  setClinicExpiresAt,
  setClinicStatus,
  setMembershipStatus,
} from "./invoice-pdf-download-access-seeds.ts";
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
import { expireRunningLease } from "./invoice-pdf-download-seeds.ts";
import {
  clearInvoiceJobs,
  readGeneration,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// B1, B2, P1-4, P1-7: §4 HTTP rows, unresolved clinic member (403), and combined §1.2 guard order (Redis DB 10).
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-guards-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let invalidate: AuthorizationInvalidator;
let patientId: string;
let invoice: { id: string; number: string };
let staffCookie: string;
let noMemberCookie: string;
const sealedByKey = new Map<string, { ciphertext: Buffer; storedLength: number }>();

const store = createDownloadObjects((key) => {
  const item = sealedByKey.get(key);
  if (!item) throw new Error("missing_object");
  return streamOf(item.ciphertext, item.storedLength);
});

async function signInClinic(email: string): Promise<string> {
  const res = await h.app.inject({
    method: "POST",
    url: "/auth/sign-in/email",
    headers: { host: new URL(APP).host, origin: APP, "content-type": "application/json" },
    payload: JSON.stringify({ email, password }),
  });
  if (res.statusCode !== 200) throw new Error(`sign-in ${res.statusCode} ${res.body}`);
  const raw = res.headers["set-cookie"];
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return cookies.map((c) => c.split(";")[0] ?? "").join("; ");
}

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  h = await openDownloadHarness(
    { invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects } },
    { REDIS_URL },
  );
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
  staffCookie = (await platformStaff(h)).cookie;

  // P1-7: real clinic user with NO membership row -> 403 forbidden.
  const orphan = await createUser(h, h.areaAuth.of("clinic"), "orphan");
  noMemberCookie = await signInClinic(orphan.email);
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

describe("invoice PDF download §4 rows and full §1.2 guard order (B1 / B2 / P1-7)", () => {
  it("covers §4 past-deadline ready, lawful expired-lease running, stale version, and single-GET 200 (B1)", async () => {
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
      status: "ready",
      readyUntilSql: "clock_timestamp() - interval '1 millisecond'",
    });
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      409,
      "pdf_request_required",
    );
    expect(store.calls).toEqual([]);

    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const runningId = await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version,
      revision: gen.revision,
      status: "running",
    });
    await expireRunningLease(h.owner, C.clinicId, runningId);
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      409,
      "pdf_pending",
    );
    expect(store.calls).toEqual([]);

    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    await seedDownloadBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: gen.version + 1,
      revision: gen.revision,
    });
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      409,
      "pdf_request_required",
    );
    expect(store.calls).toEqual([]);

    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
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
    expectPdfDownloadHeaders(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
      invoice.number,
      plain,
    );
    expect(store.calls).toHaveLength(1);
  });

  it("checks the §1.2 guard order incl. unresolved member 403 and combined denials (B2 / P1-7)", async () => {
    const since = new Date();
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: staffCookie, host: PLATFORM }),
      404,
      "not_found",
    );
    expectRefusalNoDocument(await downloadGet(h, downloadUrl(invoice.id)), 401, "unauthorized");
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: noMemberCookie }),
      403,
      "forbidden",
    );

    const roleId = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const inactive = await memberOn(h, C.admin, roleId);
    await setMembershipStatus(h.owner, C.clinicId, inactive.memberId, "deactivated");
    await setClinicStatus(h.owner, C.clinicId, "suspended");
    await setModule(h, invalidate, C.clinicId, "finance", false);
    await invalidate.clinicChanged(C.clinicId);
    try {
      // Inactive beats suspended and finance off.
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: inactive.cookie }),
        401,
        "account_disabled",
      );
      // Suspended beats finance off and missing key.
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.priceReader.cookie }),
        403,
        "subscription_blocked",
      );
      await setClinicStatus(h.owner, C.clinicId, "active");
      await setClinicExpiresAt(
        h.owner,
        C.clinicId,
        "clock_timestamp() - interval '1 minute'",
        false,
      );
      await invalidate.clinicChanged(C.clinicId);
      // Expired beats finance off and missing key.
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.priceReader.cookie }),
        403,
        "subscription_blocked",
      );
      await setClinicExpiresAt(h.owner, C.clinicId, "clock_timestamp() + interval '30 days'", true);
      await invalidate.clinicChanged(C.clinicId);
      // Finance off beats missing key.
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.priceReader.cookie }),
        403,
        "module_disabled",
      );
    } finally {
      await setClinicStatus(h.owner, C.clinicId, "active");
      await setClinicExpiresAt(h.owner, C.clinicId, "clock_timestamp() + interval '30 days'", true);
      await setModule(h, invalidate, C.clinicId, "finance", true);
    }
    expectRefusalNoDocument(
      await downloadGet(h, downloadUrl(invoice.id), { cookie: C.priceReader.cookie }),
      403,
      "forbidden",
    );
    expect(await listDownloadRateKeys(redis)).toEqual([]);
    expect(store.calls).toEqual([]);
    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });
});

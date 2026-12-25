import { randomUUID } from "node:crypto";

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
  auditSince,
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearStatusRateKeys,
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P2 + P3: reach and refusal order on both the off gate and the enabled status route (Redis DB 3).
const REDIS_URL = redisDbUrl(3);
let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
});

beforeEach(async () => {
  await clearStatusRateKeys(redis);
});

afterAll(async () => {
  await clearStatusRateKeys(redis);
  await redis?.quit();
});

describe.each([
  ["off", false, 503],
  ["on", true, 200],
] as const)("invoice PDF status reach and refusals (%s)", (_mode, enabled, allowedStatus) => {
  let h: Harness;
  let C: FinanceClinic;
  let invalidate: AuthorizationInvalidator;
  let invoiceD: { id: string; number: string };
  let invoiceR: { id: string; number: string };
  let invoiceOwnLive: { id: string; number: string };
  let invoiceOwnCancelled: { id: string; number: string };
  let ownDoctor: { readonly cookie: string };
  let branchAndOwn: Awaited<ReturnType<typeof memberOn>>;
  let allBranches: Awaited<ReturnType<typeof memberOn>>;
  let noInvoiceKey: Awaited<ReturnType<typeof memberOn>>;
  let staffCookie: string;

  beforeAll(async () => {
    h = await openStatusHarness(
      enabled ? { invoicePdfStatus: { rendererRevision: "test-v1" } } : {},
      { REDIS_URL },
    );
    invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    C = await financeClinic(h, invalidate);
    await setPrefixes(h, C);

    const pD = await patientIn(h, C, C.branchD);
    const pR = await patientIn(h, C, C.branchR);
    const pCancelled = await patientIn(h, C, C.branchD);
    invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
    invoiceR = await manualInvoice(h, C.admin.cookie, pR, C.branchR);

    await serviceAppointment(h, C, pD, "09:00", "arrived");
    invoiceOwnLive = invoiceD;
    await serviceAppointment(h, C, pCancelled, "10:00", "cancelled");
    invoiceOwnCancelled = await manualInvoice(h, C.admin.cookie, pCancelled, C.branchD);

    ownDoctor = C.doctor;
    branchAndOwn = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:branch", "view:invoices:own"]),
      { allBranches: false, branchIds: [C.branchR] },
    );
    // Give branchAndOwn a real own relationship with pD so 404 proves no branch->own fall-through.
    await h.owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
      status, started_at, created_at, updated_at)
      VALUES (${C.clinicId}, ${randomUUID()}, ${C.branchD}, ${pD}, ${branchAndOwn.memberId},
        'draft', now(), now(), now())`;
    allBranches = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:branch"]),
      { allBranches: true },
    );
    noInvoiceKey = C.priceReader;
    staffCookie = (await platformStaff(h)).cookie;
    await invalidate.clinicChanged(C.clinicId);
  });

  afterAll(() => closeHarness(h));

  const get = (id: string, cookie?: string, host?: string) =>
    statusGet(h, `/v1/invoices/${id}/pdf/status`, { cookie, host });

  const invoiceAuditsSince = async (since: Date) =>
    (await auditSince(h, C.clinicId, since)).filter((row) => row["entity_type"] === "invoice");

  it("enforces reach rules without writing audit rows", async () => {
    const since = new Date();
    expect((await get(invoiceD.id, C.admin.cookie)).statusCode).toBe(allowedStatus);
    expect((await get(invoiceD.id, allBranches.cookie)).statusCode).toBe(allowedStatus);
    expect((await get(invoiceR.id, C.desk.cookie)).statusCode).toBe(allowedStatus);
    expect((await get(invoiceD.id, C.desk.cookie)).statusCode).toBe(404);
    expect((await get(invoiceOwnLive.id, ownDoctor.cookie)).statusCode).toBe(allowedStatus);
    expect((await get(invoiceOwnCancelled.id, ownDoctor.cookie)).statusCode).toBe(404);
    // Strongest key wins once: branch+own on branch R does not fall through to own for branch D.
    expect((await get(invoiceD.id, branchAndOwn.cookie)).statusCode).toBe(404);
    expect((await get(invoiceR.id, branchAndOwn.cookie)).statusCode).toBe(allowedStatus);
    expect(await invoiceAuditsSince(since)).toEqual([]);
  });

  it("denies an inactive assigned branch as 404", async () => {
    await h.owner`UPDATE branches SET is_active = false WHERE clinic_id = ${C.clinicId} AND id = ${C.branchR}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const res = await get(invoiceR.id, C.desk.cookie);
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("not_found");
    } finally {
      await h.owner`UPDATE branches SET is_active = true WHERE clinic_id = ${C.clinicId} AND id = ${C.branchR}`;
      await invalidate.clinicChanged(C.clinicId);
    }
  });

  it("denies when permission or branch is removed in DB while guard context is stale", async () => {
    const [orig] = await h.owner<{ role_id: string }[]>`
      SELECT role_id FROM memberships WHERE clinic_id = ${C.clinicId} AND id = ${C.desk.memberId}`;
    const emptyRole = await customRole(h, C.clinicId, []);
    await h.owner`UPDATE memberships SET role_id = ${emptyRole}
      WHERE clinic_id = ${C.clinicId} AND id = ${C.desk.memberId}`;
    try {
      const res = await get(invoiceR.id, C.desk.cookie);
      expect([res.statusCode, res.json().code]).toEqual([403, "forbidden"]);
    } finally {
      await h.owner`UPDATE memberships SET role_id = ${orig!.role_id}
        WHERE clinic_id = ${C.clinicId} AND id = ${C.desk.memberId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    const [branchRow] = await h.owner<{ id: string; created_at: string }[]>`
      SELECT id, created_at::text FROM membership_branches
      WHERE clinic_id = ${C.clinicId} AND membership_id = ${C.desk.memberId} AND branch_id = ${C.branchR}`;
    await h.owner`DELETE FROM membership_branches
      WHERE clinic_id = ${C.clinicId} AND membership_id = ${C.desk.memberId} AND branch_id = ${C.branchR}`;
    try {
      const res = await get(invoiceR.id, C.desk.cookie);
      expect([res.statusCode, res.json().code]).toEqual([404, "not_found"]);
    } finally {
      await h.owner`INSERT INTO membership_branches (clinic_id, id, membership_id, branch_id, created_at)
        VALUES (${C.clinicId}, ${branchRow!.id}, ${C.desk.memberId}, ${C.branchR}, ${branchRow!.created_at}::timestamptz)`;
      await invalidate.clinicChanged(C.clinicId);
    }
  });

  it("denies platform host, missing session, inactive member, subscription, module, role and missing key in order", async () => {
    const since = new Date();
    expect([
      (await get(invoiceD.id, staffCookie, PLATFORM)).statusCode,
      (await get(invoiceD.id, undefined)).statusCode,
      (await get(invoiceD.id, noInvoiceKey.cookie)).statusCode,
    ]).toEqual([404, 401, 403]);

    const [memberState] = await h.owner<{ status: string }[]>`
      SELECT status FROM memberships WHERE id = ${C.admin.memberId}`;
    await h.owner`UPDATE memberships SET status = 'deactivated' WHERE id = ${C.admin.memberId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const res = await get(invoiceD.id, C.admin.cookie);
      expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    } finally {
      await h.owner`UPDATE memberships SET status = ${memberState!.status} WHERE id = ${C.admin.memberId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    await h.owner`UPDATE clinics SET status = 'suspended' WHERE id = ${C.clinicId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const res = await get(invoiceD.id, C.admin.cookie);
      expect([res.statusCode, res.json().code]).toEqual([403, "subscription_blocked"]);
    } finally {
      await h.owner`UPDATE clinics SET status = 'active' WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    const [exp] = await h.owner<{ expires_at: string }[]>`
      SELECT expires_at::text FROM clinics WHERE id = ${C.clinicId}`;
    await h.owner`UPDATE clinics SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = ${C.clinicId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const res = await get(invoiceD.id, C.admin.cookie);
      expect([res.statusCode, res.json().code]).toEqual([403, "subscription_blocked"]);
    } finally {
      await h.owner`UPDATE clinics SET expires_at = ${exp!.expires_at}::timestamptz WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    await setModule(h, invalidate, C.clinicId, "finance", false);
    try {
      const res = await get(invoiceD.id, C.admin.cookie);
      expect([res.statusCode, res.json().code]).toEqual([403, "module_disabled"]);
    } finally {
      await setModule(h, invalidate, C.clinicId, "finance", true);
    }

    const inactiveRole = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const roleMember = await memberOn(h, C.admin, inactiveRole);
    await h.owner`UPDATE roles SET is_active = false WHERE id = ${inactiveRole}`;
    await invalidate.clinicChanged(C.clinicId);
    const inactiveRoleRes = await get(invoiceD.id, roleMember.cookie);
    expect([inactiveRoleRes.statusCode, inactiveRoleRes.json().code]).toEqual([403, "forbidden"]);
    // Filter to invoice rows so fixture calls (setModule/customRole/memberOn) do not trigger false failures.
    expect(await invoiceAuditsSince(since)).toEqual([]);
  });
});

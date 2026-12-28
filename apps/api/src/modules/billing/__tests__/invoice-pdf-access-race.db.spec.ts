import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import {
  AUTHORIZATION_INVALIDATOR,
  PgBillingExportAccess,
  type AuthorizationInvalidator,
} from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  auditSince,
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearStatusRateKeys,
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// Amendment 1 DB race proofs on the enabled status route (Redis logical DB 6).
const REDIS_URL = redisDbUrl(6);
let h: Harness;
let C: FinanceClinic;
let invalidate: AuthorizationInvalidator;
let redis: Redis;
let invoiceD: { id: string; number: string };
let patientD: string;

const ledgerCount = async (invoiceId: string) => {
  const [row] = await h.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM invoice_pdf_jobs
    WHERE clinic_id = ${C.clinicId} AND invoice_id = ${invoiceId}`;
  return row?.n ?? 0;
};

const invoiceAuditsSince = async (since: Date) =>
  (await auditSince(h, C.clinicId, since)).filter((row) => row["entity_type"] === "invoice");

async function withAccessBarrier<T>(
  targetUserId: string,
  onBeforeSecondRead: () => Promise<void>,
  run: () => Promise<T>,
): Promise<{ result: T; reads: number }> {
  const original = PgBillingExportAccess.prototype.read;
  let reads = 0;
  let fired = false;
  PgBillingExportAccess.prototype.read = async function (tx, clinicId, userId) {
    if (userId === targetUserId) {
      reads += 1;
      if (reads === 2 && !fired) {
        fired = true;
        await onBeforeSecondRead();
      }
    }
    return original.call(this, tx, clinicId, userId);
  };
  try {
    const result = await run();
    return { result, reads };
  } finally {
    PgBillingExportAccess.prototype.read = original;
  }
}

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearStatusRateKeys(redis);
  h = await openStatusHarness({ invoicePdfStatus: { rendererRevision: "test-v1" } }, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  patientD = await patientIn(h, C, C.branchD);
  invoiceD = await manualInvoice(h, C.admin.cookie, patientD, C.branchD);
});

beforeEach(async () => {
  await clearStatusRateKeys(redis);
});

afterAll(async () => {
  await clearStatusRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("status route recheck races (Amendment 1)", () => {
  it("denies 404 when a branch member's branch assignment is removed between authorize and recheck", async () => {
    const branchRole = await customRole(h, C.clinicId, ["view:invoices:branch"]);
    const member = await memberOn(h, C.admin, branchRole, {
      allBranches: false,
      branchIds: [C.branchD],
    });
    await invalidate.clinicChanged(C.clinicId);

    const since = new Date();
    const { result: res, reads } = await withAccessBarrier(
      member.userId,
      async () => {
        await h.owner`DELETE FROM membership_branches
          WHERE clinic_id = ${C.clinicId} AND membership_id = ${member.memberId} AND branch_id = ${C.branchD}`;
      },
      () => statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, { cookie: member.cookie }),
    );
    expect(reads).toBe(2);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("not_found");
    expect(res.json().details).toBeUndefined();
    expect(await ledgerCount(invoiceD.id)).toBe(0);
    expect(await invoiceAuditsSince(since)).toEqual([]);
  });

  it("denies 404 when an own member's role changes to another branch between relationship read and second access read", async () => {
    const ownRole = await customRole(h, C.clinicId, ["view:invoices:own"]);
    const otherBranchRole = await customRole(h, C.clinicId, ["view:invoices:branch"]);
    const member = await memberOn(h, C.admin, ownRole, {
      allBranches: false,
      branchIds: [C.branchR],
    });
    await h.owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
      status, started_at, created_at, updated_at)
      VALUES (${C.clinicId}, ${randomUUID()}, ${C.branchD}, ${patientD}, ${member.memberId},
        'draft', now(), now(), now())`;
    await invalidate.clinicChanged(C.clinicId);

    const since = new Date();
    const { result: res, reads } = await withAccessBarrier(
      member.userId,
      async () => {
        await h.owner`UPDATE memberships SET role_id = ${otherBranchRole}
          WHERE clinic_id = ${C.clinicId} AND id = ${member.memberId}`;
      },
      () => statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, { cookie: member.cookie }),
    );
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe("not_found");
    expect(await ledgerCount(invoiceD.id)).toBe(0);
    expect(await invoiceAuditsSince(since)).toEqual([]);
  });

  it("allows 200 when an own member's role changes to clinic reach between relationship read and second access read", async () => {
    const ownRole = await customRole(h, C.clinicId, ["view:invoices:own"]);
    const clinicRole = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const member = await memberOn(h, C.admin, ownRole, {
      allBranches: false,
      branchIds: [C.branchR],
    });
    await h.owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
      status, started_at, created_at, updated_at)
      VALUES (${C.clinicId}, ${randomUUID()}, ${C.branchD}, ${patientD}, ${member.memberId},
        'draft', now(), now(), now())`;
    await invalidate.clinicChanged(C.clinicId);

    const since = new Date();
    const { result: res, reads } = await withAccessBarrier(
      member.userId,
      async () => {
        await h.owner`UPDATE memberships SET role_id = ${clinicRole}
          WHERE clinic_id = ${C.clinicId} AND id = ${member.memberId}`;
      },
      () => statusGet(h, `/v1/invoices/${invoiceD.id}/pdf/status`, { cookie: member.cookie }),
    );
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ status: "request_required" });
    expect(await ledgerCount(invoiceD.id)).toBe(0);
    expect(await invoiceAuditsSince(since)).toEqual([]);
  });
});

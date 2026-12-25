import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn, setModule } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearRequestRateKeys,
  freshKey,
  openAsyncOwner,
  readJobRows,
  readKeyRows,
  releaseLiveJobs,
  requestPost,
  requestUrl,
  waitForBlockedByPid,
} from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, openStatusHarness, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P12: revocation during advisory, patient and invoice lock waits; cross-clinic/member key isolation. Redis DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let invalidate: AuthorizationInvalidator;
let C: FinanceClinic;
let otherC: FinanceClinic;
let pD: string;
let invoiceD: { id: string; number: string };
let otherInvoice: { id: string; number: string };

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  otherC = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  await setPrefixes(h, otherC);
  pD = await patientIn(h, C, C.branchD);
  invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
  otherInvoice = await manualInvoice(
    h,
    otherC.admin.cookie,
    await patientIn(h, otherC, otherC.branchD),
    otherC.branchD,
  );
  await invalidate.clinicChanged(C.clinicId);
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id IN (${C.clinicId}, ${otherC.clinicId}) AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (h && otherC) await releaseLiveJobs(h.owner, otherC.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

async function runWhileLocked(
  lockSql: (tx: ReturnType<typeof openAsyncOwner>) => Promise<unknown>,
  member: { cookie: string; userId: string },
  revoke: () => Promise<void>,
) {
  const blocker = openAsyncOwner();
  let releaseLock!: () => void;
  let lockHeld!: () => void;
  const heldPromise = new Promise<void>((r) => (lockHeld = r));
  const releasePromise = new Promise<void>((r) => (releaseLock = r));
  let blockerPid = 0;
  let pending: Promise<Awaited<ReturnType<typeof requestPost>>> | undefined;

  const lockTx = blocker.begin(async (tx) => {
    const [pidRow] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    blockerPid = pidRow!.pid;
    await lockSql(tx as unknown as ReturnType<typeof openAsyncOwner>);
    lockHeld();
    await releasePromise;
  });

  try {
    await heldPromise;
    const key = freshKey();
    pending = requestPost(h, requestUrl(invoiceD.id), {
      cookie: member.cookie,
      idempotencyKey: key,
    });
    await waitForBlockedByPid(h.owner, blockerPid);
    await revoke();
    releaseLock();
    await lockTx;
    const res = await pending;
    return { res, key };
  } finally {
    releaseLock();
    await pending?.catch(() => undefined);
    await lockTx.catch(() => undefined);
    await blocker.end();
  }
}

describe("invoice PDF revocation during lock waits (P12)", () => {
  it("denies and rolls back key and admission when deactivated while waiting on the clinic admission lock", async () => {
    const role = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const victim = await memberOn(h, C.admin, role);
    await invalidate.clinicChanged(C.clinicId);

    const { res, key } = await runWhileLocked(
      (tx) =>
        tx`SELECT pg_advisory_xact_lock(hashtextextended(${`pdf_admission:${C.clinicId}`}, 0))`,
      victim,
      async () => {
        await h.owner`UPDATE memberships SET status = 'deactivated' WHERE clinic_id = ${C.clinicId} AND id = ${victim.memberId}`;
      },
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await readKeyRows(h.owner, C.clinicId, victim.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
  });

  it("denies when role is changed while waiting on the patient row lock", async () => {
    const role = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const emptyRole = await customRole(h, C.clinicId, []);
    const victim = await memberOn(h, C.admin, role);
    await invalidate.clinicChanged(C.clinicId);

    const { res, key } = await runWhileLocked(
      (tx) => tx`SELECT id FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${pD} FOR UPDATE`,
      victim,
      async () => {
        await h.owner`UPDATE memberships SET role_id = ${emptyRole} WHERE clinic_id = ${C.clinicId} AND id = ${victim.memberId}`;
      },
    );
    expect([res.statusCode, res.json().code]).toEqual([403, "forbidden"]);
    expect(await readKeyRows(h.owner, C.clinicId, victim.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
  });

  it("denies when branch is dropped while waiting on the invoice row lock", async () => {
    const role = await customRole(h, C.clinicId, ["view:invoices:branch"]);
    const victim = await memberOn(h, C.admin, role, { allBranches: false, branchIds: [C.branchD] });
    await invalidate.clinicChanged(C.clinicId);

    const { res, key } = await runWhileLocked(
      (tx) =>
        tx`SELECT id FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoiceD.id} FOR UPDATE`,
      victim,
      async () => {
        await h.owner`DELETE FROM membership_branches WHERE clinic_id = ${C.clinicId} AND membership_id = ${victim.memberId}`;
      },
    );
    // Amendment 1 (contract-a.md §4): recheck tests the known invoice against the fresh reach.
    expect([res.statusCode, res.json().code]).toEqual([404, "not_found"]);
    expect(await readKeyRows(h.owner, C.clinicId, victim.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
  });

  it("denies when subscription is blocked while waiting on the patient row lock", async () => {
    // Admission lock cannot be used: PgPdfHeaderRevisions.read already holds FOR SHARE on clinics before admitPdf.
    const { res, key } = await runWhileLocked(
      (tx) => tx`SELECT id FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${pD} FOR UPDATE`,
      C.admin,
      async () => {
        await h.owner`UPDATE clinics SET status = 'suspended' WHERE id = ${C.clinicId}`;
      },
    );
    try {
      expect([res.statusCode, res.json().code]).toEqual([403, "subscription_blocked"]);
      expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
      expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
    } finally {
      await h.owner`UPDATE clinics SET status = 'active' WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }
  });

  it("denies when finance is switched off while waiting on the patient row lock", async () => {
    const { res, key } = await runWhileLocked(
      (tx) => tx`SELECT id FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${pD} FOR UPDATE`,
      C.admin,
      async () => {
        await setModule(h, invalidate, C.clinicId, "finance", false);
      },
    );
    try {
      expect([res.statusCode, res.json().code]).toEqual([403, "module_disabled"]);
      expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
      expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
    } finally {
      await setModule(h, invalidate, C.clinicId, "finance", true);
    }
  });

  it("prevents a key scoped in one clinic from reading another clinic's result", async () => {
    const key = freshKey();
    const first = await requestPost(h, requestUrl(otherInvoice.id), {
      cookie: otherC.admin.cookie,
      idempotencyKey: key,
    });
    expect(first.statusCode).toBe(202);
    const second = await requestPost(h, requestUrl(otherInvoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect([second.statusCode, second.json().code]).toEqual([404, "not_found"]);
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
  });
});

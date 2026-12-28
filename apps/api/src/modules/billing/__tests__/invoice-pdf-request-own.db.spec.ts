import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { requestHash } from "../../../shared/idempotency.ts";
import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearRequestRateKeys,
  countPdfOrInvoiceAudits,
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

// P2-3: own/branch+own reach on POST plus capacity-row and idempotency-replay wait revocations. Redis DB 7.
const REDIS_URL = redisDbUrl(7);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let invalidate: AuthorizationInvalidator;
let C: FinanceClinic;
let invoiceOwnLive: { id: string; number: string };
let invoiceOwnVisit: { id: string; number: string };
let invoiceOwnCancelled: { id: string; number: string };
let invoiceUnrelated: { id: string; number: string };
let invoiceR: { id: string; number: string };
let branchAndOwn: Awaited<ReturnType<typeof memberOn>>;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);

  const pLive = await patientIn(h, C, C.branchD);
  await serviceAppointment(h, C, pLive, "09:00", "arrived");
  invoiceOwnLive = await manualInvoice(h, C.admin.cookie, pLive, C.branchD);

  const pVisit = await patientIn(h, C, C.branchD);
  await serviceAppointment(h, C, pVisit, "10:00", "cancelled");
  await h.owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
    status, started_at, created_at, updated_at)
    VALUES (${C.clinicId}, ${randomUUID()}, ${C.branchD}, ${pVisit}, ${C.doctor.memberId},
      'draft', now(), now(), now())`;
  invoiceOwnVisit = await manualInvoice(h, C.admin.cookie, pVisit, C.branchD);

  const pCancelled = await patientIn(h, C, C.branchD);
  await serviceAppointment(h, C, pCancelled, "11:00", "cancelled");
  invoiceOwnCancelled = await manualInvoice(h, C.admin.cookie, pCancelled, C.branchD);

  invoiceUnrelated = await manualInvoice(
    h,
    C.admin.cookie,
    await patientIn(h, C, C.branchD),
    C.branchD,
  );
  invoiceR = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchR), C.branchR);

  branchAndOwn = await memberOn(
    h,
    C.admin,
    await customRole(h, C.clinicId, ["view:invoices:branch", "view:invoices:own"]),
    { allBranches: false, branchIds: [C.branchR] },
  );
  // Give branchAndOwn an own visit on pLive (branch D) so 404 proves strongest-scope branch wins.
  await h.owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
    status, started_at, created_at, updated_at)
    VALUES (${C.clinicId}, ${randomUUID()}, ${C.branchD}, ${pLive}, ${branchAndOwn.memberId},
      'draft', now(), now(), now())`;
  await invalidate.clinicChanged(C.clinicId);
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  for (const inv of [
    invoiceOwnLive,
    invoiceOwnVisit,
    invoiceOwnCancelled,
    invoiceUnrelated,
    invoiceR,
  ]) {
    await clearInvoiceJobs(h.owner, C.clinicId, inv.id);
  }
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

async function runWhileLocked(
  invoiceId: string,
  lockSql: (tx: ReturnType<typeof openAsyncOwner>) => Promise<unknown>,
  member: { cookie: string; userId: string },
  key: string,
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
    pending = requestPost(h, requestUrl(invoiceId), {
      cookie: member.cookie,
      idempotencyKey: key,
    });
    await waitForBlockedByPid(h.owner, blockerPid);
    await revoke();
    releaseLock();
    await lockTx;
    return await pending;
  } finally {
    releaseLock();
    await pending?.catch(() => undefined);
    await lockTx.catch(() => undefined);
    await blocker.end();
  }
}

describe("POST /v1/invoices/:id/pdf own reach and remaining P12 waits", () => {
  it("enforces own reach for live appointment, visit-only, cancelled and unrelated patients, and branch+own strongest scope", async () => {
    const since = new Date();
    expect(
      (
        await requestPost(h, requestUrl(invoiceOwnLive.id), {
          cookie: C.doctor.cookie,
          idempotencyKey: freshKey(),
        })
      ).statusCode,
    ).toBe(202);
    expect(
      (
        await requestPost(h, requestUrl(invoiceOwnVisit.id), {
          cookie: C.doctor.cookie,
          idempotencyKey: freshKey(),
        })
      ).statusCode,
    ).toBe(202);
    expect(
      (
        await requestPost(h, requestUrl(invoiceOwnCancelled.id), {
          cookie: C.doctor.cookie,
          idempotencyKey: freshKey(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await requestPost(h, requestUrl(invoiceUnrelated.id), {
          cookie: C.doctor.cookie,
          idempotencyKey: freshKey(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await requestPost(h, requestUrl(invoiceOwnLive.id), {
          cookie: branchAndOwn.cookie,
          idempotencyKey: freshKey(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await requestPost(h, requestUrl(invoiceR.id), {
          cookie: branchAndOwn.cookie,
          idempotencyKey: freshKey(),
        })
      ).statusCode,
    ).toBe(202);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });

  it("denies and rolls back when deactivated while waiting on the invoice_pdf_capacity row", async () => {
    const victim = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:clinic"]),
    );
    await invalidate.clinicChanged(C.clinicId);
    const key = freshKey();
    const res = await runWhileLocked(
      invoiceUnrelated.id,
      (tx) => tx`SELECT 1 FROM invoice_pdf_capacity FOR UPDATE`,
      victim,
      key,
      async () => {
        await h.owner`UPDATE memberships SET status = 'deactivated' WHERE clinic_id = ${C.clinicId} AND id = ${victim.memberId}`;
      },
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await readKeyRows(h.owner, C.clinicId, victim.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceUnrelated.id)).toEqual([]);
  });

  it("denies when deactivated while waiting on an idempotency key that then replays", async () => {
    const victim = await memberOn(
      h,
      C.admin,
      await customRole(h, C.clinicId, ["view:invoices:clinic"]),
    );
    await invalidate.clinicChanged(C.clinicId);
    const key = freshKey();
    const hash = requestHash({ invoiceId: invoiceUnrelated.id });
    const res = await runWhileLocked(
      invoiceUnrelated.id,
      (tx) =>
        tx`INSERT INTO clinic_idempotency_keys
          (clinic_id, id, scope, key, request_hash, response, created_at)
          VALUES (${C.clinicId}, ${randomUUID()}, ${`invoice:pdf:${victim.userId}`},
            ${key}, ${hash}, ${JSON.stringify({ invoiceId: invoiceUnrelated.id })}::text::jsonb, now())`,
      victim,
      key,
      async () => {
        await h.owner`UPDATE memberships SET status = 'deactivated' WHERE clinic_id = ${C.clinicId} AND id = ${victim.memberId}`;
      },
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceUnrelated.id)).toEqual([]);
  });
});

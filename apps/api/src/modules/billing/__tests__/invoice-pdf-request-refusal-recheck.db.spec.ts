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
import {
  clearInvoiceJobs,
  openStatusHarness,
  readGeneration,
  redisDbUrl,
  seedCompleteBundle,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// Amendment 2 (P1-1): refusal paths that follow a wait must recheck access first. Redis DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let invalidate: AuthorizationInvalidator;
let C: FinanceClinic;
let pD: string;
let targetInvoice: { id: string; number: string };
let invoiceR: { id: string; number: string };
const fillerInvoices: { id: string; number: string }[] = [];

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  pD = await patientIn(h, C, C.branchD);
  targetInvoice = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
  invoiceR = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchR), C.branchR);
  for (let i = 0; i < 10; i++) {
    fillerInvoices.push(await manualInvoice(h, C.admin.cookie, pD, C.branchD));
  }
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, targetInvoice.id);
  for (const inv of fillerInvoices) await clearInvoiceJobs(h.owner, C.clinicId, inv.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

const newVictim = async () => {
  const role = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
  const victim = await memberOn(h, C.admin, role);
  await invalidate.clinicChanged(C.clinicId);
  return victim;
};

const deactivate = async (memberId: string) => {
  await h.owner`UPDATE memberships SET status = 'deactivated' WHERE clinic_id = ${C.clinicId} AND id = ${memberId}`;
};

const genOf = () =>
  readGeneration(h.owner, RENDERER, {
    clinicId: C.clinicId,
    branchId: C.branchD,
    patientId: pD,
    invoiceId: targetInvoice.id,
  });

async function runWhileLocked(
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
    pending = requestPost(h, requestUrl(targetInvoice.id), {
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

describe("POST refusal rechecks after lock waits (Amendment 2)", () => {
  it("1a: answers the revocation instead of 503 pdf_busy when deactivated during the capacity wait", async () => {
    const since = new Date();
    const victim = await newVictim();
    for (let i = 0; i < 10; i++) {
      await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: fillerInvoices[i]!.id,
        version: 1,
        revision: `${RENDERER}:1:1:1`,
        status: "queued",
        slot: i + 1,
      });
    }
    const key = freshKey();
    const res = await runWhileLocked(
      (tx) =>
        tx`SELECT pg_advisory_xact_lock(hashtextextended(${`pdf_admission:${C.clinicId}`}, 0))`,
      victim,
      key,
      () => deactivate(victim.memberId),
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(await readKeyRows(h.owner, C.clinicId, victim.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });

  it("1b: answers the revocation instead of 503 pdf_render_failed when deactivated during a new-key wait on invalid ready evidence", async () => {
    const since = new Date();
    const victim = await newVictim();
    const gen = await genOf();
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: targetInvoice.id,
      ...gen,
      writerStopped: false,
    });
    const key = freshKey();
    const res = await runWhileLocked(
      (tx) => tx`SELECT id FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${pD} FOR UPDATE`,
      victim,
      key,
      () => deactivate(victim.memberId),
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await readKeyRows(h.owner, C.clinicId, victim.userId, key)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });

  it("1c: answers the revocation instead of 503 pdf_render_failed when deactivated during a replay wait on invalid ready evidence", async () => {
    const since = new Date();
    const victim = await newVictim();
    const gen = await genOf();
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: targetInvoice.id,
      ...gen,
      status: "queued",
    });
    const key = freshKey();
    expect(
      (
        await requestPost(h, requestUrl(targetInvoice.id), {
          cookie: victim.cookie,
          idempotencyKey: key,
        })
      ).statusCode,
    ).toBe(202);
    await clearInvoiceJobs(h.owner, C.clinicId, targetInvoice.id);
    const { uploadId } = await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: targetInvoice.id,
      ...gen,
      writerStopped: false,
    });
    const [upload] = await h.owner<{ stopped: string | null }[]>`
      SELECT writer_stopped_at::text AS stopped FROM invoice_pdf_upload_attempts
      WHERE clinic_id = ${C.clinicId} AND id = ${uploadId}`;
    expect(upload?.stopped).toBeNull();

    const res = await runWhileLocked(
      (tx) => tx`SELECT id FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${pD} FOR UPDATE`,
      victim,
      key,
      () => deactivate(victim.memberId),
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });

  it("1d: answers the revocation instead of 409 idempotency_conflict when deactivated during an idempotency wait", async () => {
    const since = new Date();
    const victim = await newVictim();
    const key = freshKey();
    const conflictHash = requestHash({ invoiceId: invoiceR.id });
    const res = await runWhileLocked(
      (tx) =>
        tx`INSERT INTO clinic_idempotency_keys
          (clinic_id, id, scope, key, request_hash, response, created_at)
          VALUES (${C.clinicId}, ${randomUUID()}, ${`invoice:pdf:${victim.userId}`},
            ${key}, ${conflictHash}, ${JSON.stringify({ invoiceId: invoiceR.id })}::text::jsonb, now())`,
      victim,
      key,
      () => deactivate(victim.memberId),
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });

  it("1e: answers the revocation instead of 409 idempotency_conflict when deactivated during a replay wait whose stored response names another invoice", async () => {
    const since = new Date();
    const victim = await newVictim();
    const key = freshKey();
    const targetHash = requestHash({ invoiceId: targetInvoice.id });
    const res = await runWhileLocked(
      async (tx) => {
        await tx`INSERT INTO clinic_idempotency_keys
          (clinic_id, id, scope, key, request_hash, response, created_at)
          VALUES (${C.clinicId}, ${randomUUID()}, ${`invoice:pdf:${victim.userId}`},
            ${key}, ${targetHash}, ${JSON.stringify({ invoiceId: invoiceR.id })}::text::jsonb, now())`;
        const [seeded] = await tx<{ kind: string; invoiceId: string | null }[]>`
          SELECT jsonb_typeof(response) AS kind, response->>'invoiceId' AS "invoiceId"
          FROM clinic_idempotency_keys
          WHERE clinic_id = ${C.clinicId} AND scope = ${`invoice:pdf:${victim.userId}`} AND key = ${key}`;
        expect(seeded).toEqual({ kind: "object", invoiceId: invoiceR.id });
      },
      victim,
      key,
      () => deactivate(victim.memberId),
    );
    expect([res.statusCode, res.json().code]).toEqual([401, "account_disabled"]);
    expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });
});

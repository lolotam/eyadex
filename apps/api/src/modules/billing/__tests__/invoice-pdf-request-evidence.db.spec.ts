import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { requestHash } from "../../../shared/idempotency.ts";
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
  clearRequestRateKeys,
  expectNoPdfHeaders,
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

// Proofs 1-4: pdf_render_failed, exact key payload, stored-response checks, locked invoice version. Redis DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let C: FinanceClinic;
let pD: string;
let invoiceD: { id: string; number: string };
let invoiceR: { id: string; number: string };

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  pD = await patientIn(h, C, C.branchD);
  invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
  invoiceR = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchR), C.branchR);
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceR.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

const genOf = () =>
  readGeneration(h.owner, RENDERER, {
    clinicId: C.clinicId,
    branchId: C.branchD,
    patientId: pD,
    invoiceId: invoiceD.id,
  });

describe("invoice PDF request evidence, key payload and locked version proofs", () => {
  it("answers 503 pdf_render_failed with no details and rolls back a new key on inconsistent ready evidence", async () => {
    const gen = await genOf();
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoiceD.id,
      ...gen,
      writerStopped: false,
    });
    const key = freshKey();
    const res = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("pdf_render_failed");
    expect(res.json().details).toBeUndefined();
    expectNoPdfHeaders(res.headers);
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
  });

  it("answers 503 pdf_render_failed with no details on a replay when the generation has inconsistent ready evidence", async () => {
    const gen = await genOf();
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoiceD.id,
      ...gen,
      status: "queued",
    });
    const key = freshKey();
    expect(
      (
        await requestPost(h, requestUrl(invoiceD.id), {
          cookie: C.admin.cookie,
          idempotencyKey: key,
        })
      ).statusCode,
    ).toBe(202);

    await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoiceD.id,
      ...gen,
      writerStopped: false,
    });
    const replay = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(replay.statusCode).toBe(503);
    expect(replay.json().code).toBe("pdf_render_failed");
    expect(replay.json().details).toBeUndefined();
    expectNoPdfHeaders(replay.headers);
  });

  it("stores exactly { invoiceId } in clinic_idempotency_keys.response after 202 and after replay", async () => {
    const key = freshKey();
    const first = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(first.statusCode).toBe(202);
    const [afterFirst] = await readKeyRows(h.owner, C.clinicId, C.admin.userId, key);
    expect(afterFirst?.response).toStrictEqual({ invoiceId: invoiceD.id });

    const replay = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(replay.statusCode).toBe(202);
    const [afterReplay] = await readKeyRows(h.owner, C.clinicId, C.admin.userId, key);
    expect(afterReplay?.response).toStrictEqual({ invoiceId: invoiceD.id });
  });

  it.each<[string, unknown]>([
    ["another invoice id", () => ({ invoiceId: invoiceR.id })],
    ["a non-object JSON string", () => "not-an-object"],
    ["a JSON array", () => [invoiceD.id]],
    ["an object without invoiceId", () => ({})],
  ])(
    "answers 409 idempotency_conflict when stored response is %s",
    async (_label, responseFactory) => {
      const key = freshKey();
      const response = (responseFactory as () => unknown)();
      const hash = requestHash({ invoiceId: invoiceD.id });
      await h.owner`INSERT INTO clinic_idempotency_keys
        (clinic_id, id, scope, key, request_hash, response, created_at)
        VALUES (${C.clinicId}, ${randomUUID()}, ${`invoice:pdf:${C.admin.userId}`},
          ${key}, ${hash}, ${JSON.stringify(response)}::text::jsonb, now())`;
      const res = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect([res.statusCode, res.json().code]).toEqual([409, "idempotency_conflict"]);
      expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
      expectNoPdfHeaders(res.headers);
    },
  );

  it("admits the invoice version read under the lock, not the unlocked version from step 1", async () => {
    const [before] = await h.owner<{ version: number }[]>`
      SELECT version FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoiceD.id}`;
    const targetVersion = before!.version + 1;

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
      await tx`SELECT id FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoiceD.id} FOR UPDATE`;
      lockHeld();
      await releasePromise;
      await tx`UPDATE invoices SET version = ${targetVersion}
        WHERE clinic_id = ${C.clinicId} AND id = ${invoiceD.id}`;
    });

    try {
      await heldPromise;
      pending = requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      });
      await waitForBlockedByPid(h.owner, blockerPid);
      releaseLock();
      await lockTx;
      const res = await pending;
      expect(res.statusCode).toBe(202);
      const jobs = await readJobRows(h.owner, C.clinicId, invoiceD.id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.invoiceVersion).toBe(targetVersion);
    } finally {
      releaseLock();
      await pending?.catch(() => undefined);
      await lockTx.catch(() => undefined);
      await blocker.end();
    }
  });
});

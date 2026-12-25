import type { AddressInfo } from "node:net";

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
  clearRequestRateKeys,
  countPdfOrInvoiceAudits,
  expectNoPdfHeaders,
  freshKey,
  rawHttpPost,
  readJobRows,
  readKeyRows,
  releaseLiveJobs,
  requestPost,
  requestUrl,
} from "./invoice-pdf-request-fixtures.ts";
import {
  clearInvoiceJobs,
  openStatusHarness,
  readGeneration,
  redisDbUrl,
  seedCompleteBundle,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// P8 + P8a + access refusal order on the enabled POST route. Uses Redis DB 7.
const REDIS_URL = redisDbUrl(7);
const RENDERER = "test-v1";
let h: Harness;
let port: number;
let redis: Redis;
let invalidate: AuthorizationInvalidator;
let C: FinanceClinic;
let otherC: FinanceClinic;
let pD: string;
let pR: string;
let invoiceD: { id: string; number: string };
let invoiceR: { id: string; number: string };
let foreignInvoice: { id: string; number: string };

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  await h.app.listen(0, "127.0.0.1");
  port = (h.app.getHttpServer().address() as AddressInfo).port;
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  otherC = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  await setPrefixes(h, otherC);
  pD = await patientIn(h, C, C.branchD);
  pR = await patientIn(h, C, C.branchR);
  invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
  invoiceR = await manualInvoice(h, C.admin.cookie, pR, C.branchR);
  foreignInvoice = await manualInvoice(
    h,
    otherC.admin.cookie,
    await patientIn(h, otherC, otherC.branchD),
    otherC.branchD,
  );
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceR.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (h && otherC) await releaseLiveJobs(h.owner, otherC.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

const assertNoSideEffects = async (since: Date, userId: string, invoiceId: string) => {
  expect(await readKeyRows(h.owner, C.clinicId, userId)).toEqual([]);
  expect(await readJobRows(h.owner, C.clinicId, invoiceId)).toEqual([]);
  expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
};

describe("POST /v1/invoices/:id/pdf validation and responses (P8, P8a)", () => {
  const post = (id: string, opts: Parameters<typeof requestPost>[2] = {}) =>
    requestPost(h, requestUrl(id), opts);

  it("rejects missing, non-JSON, unknown-key, nested, array and null bodies with 400 validation", async () => {
    const since = new Date();
    const cases: {
      payload?: string | Record<string, unknown> | unknown[];
      contentType?: string;
    }[] = [
      { payload: "", contentType: "" },
      { payload: "not-json", contentType: "text/plain" },
      { payload: "{bad json", contentType: "application/json" },
      { payload: { extra: 1 } },
      { payload: { nested: { a: 1 } } },
      { payload: [] },
      { payload: "null" },
    ];
    for (const c of cases) {
      const res = await post(invoiceD.id, {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
        ...c,
      });
      expect([res.statusCode, res.json().code]).toEqual([400, "validation"]);
      expectNoPdfHeaders(res.headers);
    }
    await assertNoSideEffects(since, C.admin.userId, invoiceD.id);
  });

  it("rejects a non-empty query string, absent key, space, non-ASCII and >200-char keys", async () => {
    const since = new Date();
    const badQuery = await requestPost(h, `${requestUrl(invoiceD.id)}?force=true`, {
      cookie: C.admin.cookie,
      idempotencyKey: freshKey(),
    });
    expect([badQuery.statusCode, badQuery.json().code]).toEqual([400, "validation"]);
    for (const idempotencyKey of [
      undefined,
      "",
      "has space",
      "non-ascii-\u00e9",
      "a".repeat(201),
    ]) {
      const res = await post(invoiceD.id, { cookie: C.admin.cookie, idempotencyKey });
      expect([res.statusCode, res.json().code]).toEqual([400, "validation"]);
      expectNoPdfHeaders(res.headers);
    }
    await assertNoSideEffects(since, C.admin.userId, invoiceD.id);
  });

  it("rejects duplicate Idempotency-Key header fields in any case, joined or separate (P8a)", async () => {
    const since = new Date();
    const cookieLine: [string, string] = ["Cookie", C.admin.cookie];
    const duplicateFields: [string, string][][] = [
      [cookieLine, ["Idempotency-Key", freshKey()], ["Idempotency-Key", freshKey()]],
      [cookieLine, ["Idempotency-Key", freshKey()], ["idempotency-key", freshKey()]],
      [cookieLine, ["IDEMPOTENCY-KEY", freshKey()], ["Idempotency-key", freshKey()]],
    ];
    for (const headers of duplicateFields) {
      const res = await rawHttpPost(port, requestUrl(invoiceD.id), headers, "{}");
      expect([res.statusCode, res.json()["code"]]).toEqual([400, "validation"]);
      expect(res.json()["details"]).toBeUndefined();
      expectNoPdfHeaders(res.headers);
    }
    const joined = await rawHttpPost(
      port,
      requestUrl(invoiceD.id),
      [cookieLine, ["Idempotency-Key", `${freshKey()} ${freshKey()}`]],
      "{}",
    );
    expect([joined.statusCode, joined.json()["code"]]).toEqual([400, "validation"]);
    expectNoPdfHeaders(joined.headers);
    await assertNoSideEffects(since, C.admin.userId, invoiceD.id);
  });

  it("answers 202 pending with no Location, job id or Retry-After, and normalizes upper-case ids", async () => {
    const since = new Date();
    const key = freshKey();
    const res = await post(invoiceD.id, { cookie: C.admin.cookie, idempotencyKey: key });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toStrictEqual({ status: "pending" });
    expect(res.headers["location"]).toBeUndefined();
    expect(res.headers["retry-after"]).toBeUndefined();
    expectNoPdfHeaders(res.headers);

    const upper = await post(invoiceD.id.toUpperCase(), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(upper.statusCode).toBe(202);
    expect(upper.json()).toStrictEqual({ status: "pending" });
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toHaveLength(1);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });

  it("answers 200 without Retry-After or Location when existing work is ready, failed or cancelled", async () => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId: pD,
      invoiceId: invoiceD.id,
    });
    await seedCompleteBundle(h.owner, { clinicId: C.clinicId, invoiceId: invoiceD.id, ...gen });
    const ready = await post(invoiceD.id, { cookie: C.admin.cookie, idempotencyKey: freshKey() });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toStrictEqual({ status: "ready" });
    expect(ready.headers["location"]).toBeUndefined();
    expect(ready.headers["retry-after"]).toBeUndefined();
    expectNoPdfHeaders(ready.headers);

    const replayKey = freshKey();
    await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoiceD.id,
      ...gen,
      status: "queued",
    });
    expect(
      (await post(invoiceD.id, { cookie: C.admin.cookie, idempotencyKey: replayKey })).statusCode,
    ).toBe(202);
    await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoiceD.id,
      ...gen,
      status: "failed",
    });
    const failed = await post(invoiceD.id, { cookie: C.admin.cookie, idempotencyKey: replayKey });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toStrictEqual({ status: "failed" });
  });

  it("answers 404 on foreign or invisible target even for a key already used, and 409 for another visible invoice", async () => {
    const key = freshKey();
    expect(
      (await post(invoiceD.id, { cookie: C.admin.cookie, idempotencyKey: key })).statusCode,
    ).toBe(202);
    const foreign = await post(foreignInvoice.id, { cookie: C.admin.cookie, idempotencyKey: key });
    expect([foreign.statusCode, foreign.json().code]).toEqual([404, "not_found"]);

    const deskKey = freshKey();
    expect(
      (await post(invoiceR.id, { cookie: C.desk.cookie, idempotencyKey: deskKey })).statusCode,
    ).toBe(202);
    const invisible = await post(invoiceD.id, { cookie: C.desk.cookie, idempotencyKey: deskKey });
    expect([invisible.statusCode, invisible.json().code]).toEqual([404, "not_found"]);

    const conflict = await post(invoiceR.id, { cookie: C.admin.cookie, idempotencyKey: key });
    expect([conflict.statusCode, conflict.json().code]).toEqual([409, "idempotency_conflict"]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceR.id)).toHaveLength(1);
  });
});

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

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
  capacityCount,
  clearRequestRateKeys,
  freshKey,
  readJobRows,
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

// P9 + P10: idempotent admission, replay, retirement and revision/version changes. Redis DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let C: FinanceClinic;
let otherC: FinanceClinic;
let peer: { cookie: string; userId: string };
let pD: string;
let invoiceD: { id: string; number: string };
let invoiceR: { id: string; number: string };
let otherInvoice: { id: string; number: string };
let baseCap: number;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  otherC = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  await setPrefixes(h, otherC);
  peer = await memberOn(h, C.admin, await customRole(h, C.clinicId, ["view:invoices:clinic"]));
  pD = await patientIn(h, C, C.branchD);
  invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
  invoiceR = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchR), C.branchR);
  otherInvoice = await manualInvoice(
    h,
    otherC.admin.cookie,
    await patientIn(h, otherC, otherC.branchD),
    otherC.branchD,
  );
  await invalidate.clinicChanged(C.clinicId);
  baseCap = (await capacityCount(h.owner)).actual;
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceR.id);
  await clearInvoiceJobs(h.owner, otherC.clinicId, otherInvoice.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id IN (${C.clinicId}, ${otherC.clinicId}) AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (h && otherC) await releaseLiveJobs(h.owner, otherC.clinicId);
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

describe("invoice PDF admission and replay (P9)", () => {
  it("coalesces two parallel requests with the same key into one job and one slot, progressing 202 to 200", async () => {
    const key = freshKey();
    const [a, b] = await Promise.all([
      requestPost(h, requestUrl(invoiceD.id), { cookie: C.admin.cookie, idempotencyKey: key }),
      requestPost(h, requestUrl(invoiceD.id), { cookie: C.admin.cookie, idempotencyKey: key }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
    expect(a.json()).toStrictEqual({ status: "pending" });
    expect(b.json()).toStrictEqual({ status: "pending" });
    const jobs = await readJobRows(h.owner, C.clinicId, invoiceD.id);
    expect(jobs).toHaveLength(1);
    expect((await capacityCount(h.owner)).actual).toBe(baseCap + 1);

    await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
    const gen = await genOf();
    await seedCompleteBundle(h.owner, { clinicId: C.clinicId, invoiceId: invoiceD.id, ...gen });
    const after = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toStrictEqual({ status: "ready" });
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toHaveLength(1);
  });

  it("coalesces parallel requests with different keys and members without changing the ledger row", async () => {
    const results = await Promise.all([
      requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      }),
      requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      }),
      requestPost(h, requestUrl(invoiceD.id), { cookie: peer.cookie, idempotencyKey: freshKey() }),
    ]);
    for (const r of results) {
      expect(r.statusCode).toBe(202);
      expect(r.json()).toStrictEqual({ status: "pending" });
    }
    const before = await readJobRows(h.owner, C.clinicId, invoiceD.id);
    expect(before).toHaveLength(1);
    expect((await capacityCount(h.owner)).actual).toBe(baseCap + 1);

    const late = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: peer.cookie,
      idempotencyKey: freshKey(),
    });
    expect(late.statusCode).toBe(202);
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual(before);
  });

  it.each(["running", "retry_wait"] as const)(
    "replays against a %s job without admitting a duplicate",
    async (status) => {
      const gen = await genOf();
      await seedJob(h.owner, { clinicId: C.clinicId, invoiceId: invoiceD.id, ...gen, status });
      const before = await readJobRows(h.owner, C.clinicId, invoiceD.id);
      const res = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toStrictEqual({ status: "pending" });
      expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual(before);
    },
  );

  it("treats the same key string in another clinic or for another member as a separate intent", async () => {
    const sharedKey = freshKey();
    const a = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: C.admin.cookie,
      idempotencyKey: sharedKey,
    });
    const b = await requestPost(h, requestUrl(invoiceR.id), {
      cookie: peer.cookie,
      idempotencyKey: sharedKey,
    });
    const c = await requestPost(h, requestUrl(otherInvoice.id), {
      cookie: otherC.admin.cookie,
      idempotencyKey: sharedKey,
    });
    expect([a.statusCode, b.statusCode, c.statusCode]).toEqual([202, 202, 202]);
  });
});

describe("invoice PDF replay after lifecycle and revision changes (P10)", () => {
  it.each([
    ["expired", "request_required"],
    ["superseded", "request_required"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
  ] as const)(
    "does not re-enqueue on old key after %s, and admits a fresh generation on new key",
    async (terminal, expectedReplay) => {
      const oldKey = freshKey();
      expect(
        (
          await requestPost(h, requestUrl(invoiceD.id), {
            cookie: C.admin.cookie,
            idempotencyKey: oldKey,
          })
        ).statusCode,
      ).toBe(202);
      await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
      const gen = await genOf();
      const termId = await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoiceD.id,
        ...gen,
        status: terminal,
      });

      const replay = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: oldKey,
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toStrictEqual({ status: expectedReplay });
      expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toHaveLength(1);

      const fresh = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      });
      expect(fresh.statusCode).toBe(202);
      const rows = await readJobRows(h.owner, C.clinicId, invoiceD.id);
      expect(rows).toHaveLength(2);
      expect(rows.some((r) => r.id === termId)).toBe(true);
      expect(rows.some((r) => r.status === "queued")).toBe(true);
    },
  );
});

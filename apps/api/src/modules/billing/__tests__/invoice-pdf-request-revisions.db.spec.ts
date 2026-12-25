import { randomUUID } from "node:crypto";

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
  freshKey,
  readJobRows,
  releaseLiveJobs,
  requestPost,
  requestUrl,
} from "./invoice-pdf-request-fixtures.ts";
import { clearInvoiceJobs, openStatusHarness, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// P10: stale live work retirement across clinic, branch, patient, version and renderer changes. Redis DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let C: FinanceClinic;
let pD: string;
let invoiceD: { id: string; number: string };

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  pD = await patientIn(h, C, C.branchD);
  invoiceD = await manualInvoice(h, C.admin.cookie, pD, C.branchD);
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoiceD.id);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

const outboxCount = async () => {
  const [row] = await h.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM outbox_events WHERE clinic_id = ${C.clinicId}`;
  return row?.n ?? 0;
};

const invoiceVersion = async () => {
  const [row] = await h.owner<{ version: number }[]>`
    SELECT version FROM invoices WHERE clinic_id = ${C.clinicId} AND id = ${invoiceD.id}`;
  return row!.version;
};

describe("invoice PDF revision and version retirement (P10)", () => {
  it.each<[string, () => Promise<void>, boolean]>([
    [
      "clinic",
      async () => {
        await h.owner`UPDATE clinics SET name_en = ${`C-${randomUUID().slice(0, 6)}`} WHERE id = ${C.clinicId}`;
      },
      false,
    ],
    [
      "branch",
      async () => {
        await h.owner`UPDATE branches SET name_en = ${`B-${randomUUID().slice(0, 6)}`} WHERE clinic_id = ${C.clinicId} AND id = ${C.branchD}`;
      },
      false,
    ],
    [
      "patient",
      async () => {
        await h.owner`UPDATE patients SET full_name = ${`P-${randomUUID().slice(0, 6)}`} WHERE clinic_id = ${C.clinicId} AND id = ${pD}`;
      },
      false,
    ],
    [
      "version",
      async () => {
        await h.owner`UPDATE invoices SET version = version + 1 WHERE clinic_id = ${C.clinicId} AND id = ${invoiceD.id}`;
      },
      true,
    ],
  ])(
    "retires stale live work on %s change without mutating invoice or outbox",
    async (name, apply, bumpsVersion) => {
      const outboxBefore = await outboxCount();
      const verBefore = await invoiceVersion();
      const oldKey = freshKey();

      expect(
        (
          await requestPost(h, requestUrl(invoiceD.id), {
            cookie: C.admin.cookie,
            idempotencyKey: oldKey,
          })
        ).statusCode,
        name,
      ).toBe(202);
      const [oldJob] = await readJobRows(h.owner, C.clinicId, invoiceD.id);
      const oldFence = Number(oldJob!.fence);

      await apply();

      const replay = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: oldKey,
      });
      expect(replay.statusCode, name).toBe(200);
      expect(replay.json(), name).toStrictEqual({ status: "request_required" });

      expect(
        (
          await requestPost(h, requestUrl(invoiceD.id), {
            cookie: C.admin.cookie,
            idempotencyKey: freshKey(),
          })
        ).statusCode,
        name,
      ).toBe(202);
      const retired = (await readJobRows(h.owner, C.clinicId, invoiceD.id)).find(
        (r) => r.id === oldJob!.id,
      )!;
      expect(retired.status, name).toBe("superseded");
      expect(Number(retired.fence), name).toBe(oldFence + 1);
      expect(retired.clinicSlot, name).toBeNull();
      expect(retired.leaseToken, name).toBeNull();
      expect(retired.cleanupDueAt, name).not.toBeNull();
      expect(await invoiceVersion()).toBe(verBefore + (bumpsVersion ? 1 : 0));
      expect(await outboxCount()).toBe(outboxBefore);
    },
  );

  it("retires stale live work on renderer revision change without mutating invoice or outbox", async () => {
    const outboxBefore = await outboxCount();
    const verBefore = await invoiceVersion();
    const oldKey = freshKey();

    expect(
      (
        await requestPost(h, requestUrl(invoiceD.id), {
          cookie: C.admin.cookie,
          idempotencyKey: oldKey,
        })
      ).statusCode,
    ).toBe(202);
    const [oldJob] = await readJobRows(h.owner, C.clinicId, invoiceD.id);
    const oldFence = Number(oldJob!.fence);

    const otherRenderer = await openStatusHarness(
      { invoicePdfRequest: { rendererRevision: "test-v2" } },
      { REDIS_URL },
    );
    try {
      const replay = await requestPost(otherRenderer, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: oldKey,
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toStrictEqual({ status: "request_required" });

      const fresh = await requestPost(otherRenderer, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      });
      expect(fresh.statusCode).toBe(202);
    } finally {
      await closeHarness(otherRenderer);
    }

    const retired = (await readJobRows(h.owner, C.clinicId, invoiceD.id)).find(
      (r) => r.id === oldJob!.id,
    )!;
    expect(retired.status).toBe("superseded");
    expect(Number(retired.fence)).toBe(oldFence + 1);
    expect(retired.clinicSlot).toBeNull();
    expect(retired.leaseToken).toBeNull();
    expect(retired.cleanupDueAt).not.toBeNull();
    expect(await invoiceVersion()).toBe(verBefore);
    expect(await outboxCount()).toBe(outboxBefore);
  });
});

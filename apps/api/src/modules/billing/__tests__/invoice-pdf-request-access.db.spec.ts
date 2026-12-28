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
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearRequestRateKeys,
  countPdfOrInvoiceAudits,
  freshKey,
  readJobRows,
  readKeyRows,
  releaseLiveJobs,
  requestPost,
  requestUrl,
} from "./invoice-pdf-request-fixtures.ts";
import { openStatusHarness, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// PR A refusal order repeated on the enabled POST /v1/invoices/:id/pdf route. Uses Redis DB 7.
const REDIS_URL = redisDbUrl(7);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let invalidate: AuthorizationInvalidator;
let C: FinanceClinic;
let invoiceD: { id: string; number: string };
let staffCookie: string;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoiceD = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  staffCookie = (await platformStaff(h)).cookie;
});

beforeEach(async () => {
  await clearRequestRateKeys(redis);
  await h.owner`DELETE FROM clinic_idempotency_keys WHERE clinic_id = ${C.clinicId} AND scope LIKE 'invoice:pdf:%'`;
});

afterAll(async () => {
  if (h && C) await releaseLiveJobs(h.owner, C.clinicId);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

describe("POST /v1/invoices/:id/pdf access refusal order", () => {
  it("enforces PR A refusal order on POST without writing keys, jobs or audits", async () => {
    const since = new Date();
    const key = freshKey();
    const checks = await Promise.all([
      requestPost(h, requestUrl(invoiceD.id), {
        cookie: staffCookie,
        host: PLATFORM,
        idempotencyKey: key,
      }),
      requestPost(h, requestUrl(invoiceD.id), { idempotencyKey: key }),
      requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.priceReader.cookie,
        idempotencyKey: key,
      }),
      requestPost(h, requestUrl("not-a-uuid"), { cookie: C.admin.cookie, idempotencyKey: key }),
    ]);
    expect(checks.map((r) => [r.statusCode, r.json().code])).toEqual([
      [404, "not_found"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "not_found"],
    ]);

    const inactiveRole = await customRole(h, C.clinicId, ["view:invoices:clinic"]);
    const roleMember = await memberOn(h, C.admin, inactiveRole);
    await h.owner`UPDATE roles SET is_active = false WHERE id = ${inactiveRole}`;
    await invalidate.clinicChanged(C.clinicId);
    const roleRes = await requestPost(h, requestUrl(invoiceD.id), {
      cookie: roleMember.cookie,
      idempotencyKey: key,
    });
    expect([roleRes.statusCode, roleRes.json().code]).toEqual([403, "forbidden"]);

    await setModule(h, invalidate, C.clinicId, "finance", false);
    try {
      const modRes = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect([modRes.statusCode, modRes.json().code]).toEqual([403, "module_disabled"]);
    } finally {
      await setModule(h, invalidate, C.clinicId, "finance", true);
    }

    await h.owner`UPDATE clinics SET status = 'suspended' WHERE id = ${C.clinicId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const suspRes = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect([suspRes.statusCode, suspRes.json().code]).toEqual([403, "subscription_blocked"]);
    } finally {
      await h.owner`UPDATE clinics SET status = 'active' WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    const [exp] = await h.owner<{ expires_at: string }[]>`
      SELECT expires_at::text FROM clinics WHERE id = ${C.clinicId}`;
    await h.owner`UPDATE clinics SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = ${C.clinicId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const expRes = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect([expRes.statusCode, expRes.json().code]).toEqual([403, "subscription_blocked"]);
    } finally {
      await h.owner`UPDATE clinics SET expires_at = ${exp!.expires_at}::timestamptz WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    const [state] = await h.owner<{ status: string }[]>`
      SELECT status FROM memberships WHERE id = ${C.admin.memberId}`;
    await h.owner`UPDATE memberships SET status = 'deactivated' WHERE id = ${C.admin.memberId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      const inactRes = await requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect([inactRes.statusCode, inactRes.json().code]).toEqual([401, "account_disabled"]);
    } finally {
      await h.owner`UPDATE memberships SET status = ${state!.status} WHERE id = ${C.admin.memberId}`;
      await invalidate.clinicChanged(C.clinicId);
    }

    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId)).toEqual([]);
    expect(await readKeyRows(h.owner, C.clinicId, roleMember.userId)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, invoiceD.id)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });
});

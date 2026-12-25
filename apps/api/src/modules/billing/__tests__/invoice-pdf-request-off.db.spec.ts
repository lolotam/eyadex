import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closeHarness,
  PLATFORM,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { customRole, memberOn } from "../../identity/__tests__/user-fixtures.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn, setModule } from "../../medical/__tests__/medical-fixtures.ts";
import { platformStaff } from "../../platform/__tests__/platform-staff.ts";
import { INVOICE_PDF_REQUEST } from "../ports/tokens.ts";
import {
  SubmitInvoicePdf,
  UnavailableInvoicePdfRequest,
} from "../use-cases/submit-invoice-pdf/submit-invoice-pdf.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  countPdfOrInvoiceAudits,
  expectNoPdfHeaders,
  freshKey,
  listRequestRateKeys,
  clearRequestRateKeys,
  readKeyRows,
  requestPost,
  requestUrl,
  traceTenantSql,
} from "./invoice-pdf-request-fixtures.ts";
import { openStatusHarness, redisDbUrl } from "./invoice-pdf-status-fixtures.ts";

// Off gate: must run unchanged on a database migrated through 0076 only. Uses Redis DB 6.
const REDIS_URL = redisDbUrl(6);
let h: Harness;
let C: FinanceClinic;
let otherC: FinanceClinic;
let invalidate: AuthorizationInvalidator;
let invoiceD: { id: string; number: string };
let foreignInvoice: { id: string; number: string };
let staffCookie: string;
let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);

  h = await openStatusHarness({}, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  otherC = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  await setPrefixes(h, otherC);
  invoiceD = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  foreignInvoice = await manualInvoice(
    h,
    otherC.admin.cookie,
    await patientIn(h, otherC, otherC.branchD),
    otherC.branchD,
  );
  staffCookie = (await platformStaff(h)).cookie;
});

afterAll(async () => {
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

describe("POST /v1/invoices/:id/pdf off gate", () => {
  it("binds UnavailableInvoicePdfRequest when off and SubmitInvoicePdf when on", async () => {
    expect(h.app.get(INVOICE_PDF_REQUEST)).toBeInstanceOf(UnavailableInvoicePdfRequest);
    const on = await openStatusHarness(
      { invoicePdfRequest: { rendererRevision: "test-v1" } },
      { REDIS_URL },
    );
    try {
      expect(on.app.get(INVOICE_PDF_REQUEST)).toBeInstanceOf(SubmitInvoicePdf);
    } finally {
      await closeHarness(on);
    }
  });

  it("validates query, key and body shape before returning the off marker", async () => {
    const cases = [
      requestPost(h, `${requestUrl(invoiceD.id)}?x=1`, {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
      }),
      requestPost(h, requestUrl(invoiceD.id), { cookie: C.admin.cookie }),
      requestPost(h, requestUrl(invoiceD.id), {
        cookie: C.admin.cookie,
        idempotencyKey: freshKey(),
        payload: { extra: true },
      }),
    ];
    for (const pending of cases) {
      const res = await pending;
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("validation");
      expectNoPdfHeaders(res.headers);
    }
  });

  it("answers 503 pdf_unavailable with no ledger, revision, idempotency, limiter or audit activity", async () => {
    const since = new Date();
    const key = freshKey();
    const { result: res, queries } = await traceTenantSql(h, () =>
      requestPost(h, requestUrl(invoiceD.id), { cookie: C.admin.cookie, idempotencyKey: key }),
    );
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("unknown");
    expect(res.json().details).toStrictEqual({ code: "pdf_unavailable" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["retry-after"]).toBeUndefined();
    expectNoPdfHeaders(res.headers);
    for (const q of queries) {
      expect(q).not.toMatch(/invoice_pdf_|pdf_display_revision|clinic_idempotency_keys/i);
    }
    expect(await listRequestRateKeys(redis)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
    // Avoid reading ledger tables; verify no idempotency key row when table exists (pre-0077 has it).
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
  });

  it("preserves PR A refusal order while off without touching ledger or idempotency tables", async () => {
    const since = new Date();
    const key = freshKey();
    const { result: basic, queries } = await traceTenantSql(h, () =>
      Promise.all([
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
        requestPost(h, requestUrl(invoiceD.id), { cookie: C.desk.cookie, idempotencyKey: key }),
        requestPost(h, requestUrl(foreignInvoice.id), {
          cookie: C.admin.cookie,
          idempotencyKey: key,
        }),
        requestPost(h, requestUrl("not-a-uuid"), { cookie: C.admin.cookie, idempotencyKey: key }),
      ]),
    );
    expect(basic.map((r) => [r.statusCode, r.json().code])).toEqual([
      [404, "not_found"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "not_found"],
      [404, "not_found"],
      [404, "not_found"],
    ]);
    for (const q of queries) {
      expect(q).not.toMatch(/invoice_pdf_|pdf_display_revision|clinic_idempotency_keys/i);
    }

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

    expect(await listRequestRateKeys(redis)).toEqual([]);
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
    expect(await countPdfOrInvoiceAudits(h.owner, C.clinicId, since)).toBe(0);
  });
});

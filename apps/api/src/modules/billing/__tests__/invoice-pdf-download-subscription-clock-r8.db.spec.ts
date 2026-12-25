import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { DATABASE } from "../../../shared/database.provider.ts";
import { ApiError } from "../../../shared/errors.ts";
import {
  AUTHORIZATION_INVALIDATOR,
  PgBillingExportAccess,
  type AuthorizationInvalidator,
} from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import { PgBillingPatients } from "../../patients/index.ts";
import { CLOCK, type Clock } from "../../tenancy/index.ts";
import { InvoicePdfAccess } from "../use-cases/invoice-pdf-access.ts";
import {
  financeClinic,
  manualInvoice,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearDownloadRateKeys,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectRefusalNoDocument,
  openDownloadHarness,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { clearStatusRateKeys, redisDbUrl, statusGet } from "./invoice-pdf-status-fixtures.ts";

// Round 8, Guard 3 (PA1 / X5): isolate the database-clock check (`subscriptionActive`) and the
// injected-clock check (`pdfSubscriptionBlocked`) with 1-hour / 2-hour margins.
const REDIS_URL = redisDbUrl(12);
const RENDERER = "c2-r8-clock-v1";
const HOUR_MS = 3_600_000;
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let invalidate: AuthorizationInvalidator;
let invoice: { id: string; number: string };
let clockNow: Date;
let origExpiresAt: string;
const store = createDownloadObjects(() => streamOf(Buffer.from("%PDF-1.7\n"), 9));

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  h = await openDownloadHarness(
    {
      invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects },
      invoicePdfStatus: { rendererRevision: RENDERER },
    },
    { REDIS_URL },
  );
  // Capture the injected clock singleton used by InvoicePdfAccess in this app instance.
  const clock = h.app.get<Clock>(CLOCK);
  const dbNow = await h.owner<{ now: string }[]>`SELECT clock_timestamp()::text AS now`;
  clockNow = new Date(dbNow[0]!.now);
  clock.now = () => clockNow;

  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  invoice = await manualInvoice(h, C.admin.cookie, await patientIn(h, C, C.branchD), C.branchD);
  const [exp] = await h.owner<{ exp: string }[]>`
    SELECT expires_at::text AS exp FROM clinics WHERE id = ${C.clinicId}`;
  origExpiresAt = exp!.exp;
});

beforeEach(async () => {
  store.calls.length = 0;
  await clearDownloadRateKeys(redis);
  await clearStatusRateKeys(redis);
});

afterAll(async () => {
  await h.owner`UPDATE clinics SET expires_at = ${origExpiresAt}::timestamptz WHERE id = ${C.clinicId}`;
  await clearDownloadRateKeys(redis);
  await clearStatusRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("Round 8 Guard 3: independent DB-clock and injected-clock subscription checks (PA1 / X5)", () => {
  it("PA1: refuses 403 subscription_blocked when injected clock is behind db clock and expires_at is past", async () => {
    const [row] = await h.owner<{ now: string }[]>`SELECT clock_timestamp()::text AS now`;
    const dbMs = new Date(row!.now).getTime();
    // Injected clock: db - 2h (passes injected check). expires_at: db - 1h (fails DB clock_timestamp()).
    clockNow = new Date(dbMs - 2 * HOUR_MS);
    await h.owner`UPDATE clinics SET expires_at = clock_timestamp() - interval '1 hour'
      WHERE id = ${C.clinicId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        403,
        "subscription_blocked",
      );
      const st = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: C.admin.cookie,
      });
      expect(st.statusCode).toBe(403);
      expect(st.json()["code"]).toBe("subscription_blocked");
      expect(store.calls).toEqual([]);
    } finally {
      await h.owner`UPDATE clinics SET expires_at = ${origExpiresAt}::timestamptz WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }
  });

  it("X5: refuses 403 subscription_blocked when injected clock is ahead of db clock and expires_at is future", async () => {
    const [row] = await h.owner<{ now: string }[]>`SELECT clock_timestamp()::text AS now`;
    const dbMs = new Date(row!.now).getTime();
    // Injected clock: db + 2h (fails injected check). expires_at: db + 1h (passes DB clock_timestamp()).
    clockNow = new Date(dbMs + 2 * HOUR_MS);
    await h.owner`UPDATE clinics SET expires_at = clock_timestamp() + interval '1 hour'
      WHERE id = ${C.clinicId}`;
    await invalidate.clinicChanged(C.clinicId);
    try {
      expectRefusalNoDocument(
        await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie }),
        403,
        "subscription_blocked",
      );
      const st = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
        cookie: C.admin.cookie,
      });
      expect(st.statusCode).toBe(403);
      expect(st.json()["code"]).toBe("subscription_blocked");
      expect(store.calls).toEqual([]);

      // Also call InvoicePdfAccess.authorize directly so AccessGuard cannot mask the injected-clock check (X5).
      const db = h.app.get<{
        withTenant: <R>(c: string, fn: (tx: never) => Promise<R>) => Promise<R>;
      }>(DATABASE);
      const pdfAccess = new InvoicePdfAccess({
        access: new PgBillingExportAccess(),
        patients: new PgBillingPatients(),
        clock: { now: () => clockNow },
      });
      const caught = await db
        .withTenant(C.clinicId, (tx) =>
          pdfAccess.authorize(
            tx,
            {
              clinicId: C.clinicId,
              userId: C.admin.userId,
              membershipId: C.admin.memberId,
              permissions: ["view:invoices:clinic"],
              member: { all: true },
            },
            invoice.id,
          ),
        )
        .catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).code).toBe("subscription_blocked");
    } finally {
      await h.owner`UPDATE clinics SET expires_at = ${origExpiresAt}::timestamptz WHERE id = ${C.clinicId}`;
      await invalidate.clinicChanged(C.clinicId);
    }
  });
});

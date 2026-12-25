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
  capacityCount,
  clearRequestRateKeys,
  freshKey,
  readJobRows,
  readKeyRows,
  releaseLiveJobs,
  requestPost,
  requestUrl,
  traceTenantSql,
} from "./invoice-pdf-request-fixtures.ts";
import {
  clearInvoiceJobs,
  openStatusHarness,
  redisDbUrl,
  seedJob,
} from "./invoice-pdf-status-fixtures.ts";

// P11: clinic (10) and global (100) capacity saturation, unrelated rollback, lost response. Redis DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let redis: Redis;
let invalidate: AuthorizationInvalidator;
let C: FinanceClinic;
let targetInvoice: { id: string; number: string };
let fillerInvoices: { id: string; number: string }[] = [];
const fillerClinics: { clinicId: string; jobIds: string[] }[] = [];

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearRequestRateKeys(redis);
  h = await openStatusHarness({ invoicePdfRequest: { rendererRevision: RENDERER } }, { REDIS_URL });
  invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  const p = await patientIn(h, C, C.branchD);
  targetInvoice = await manualInvoice(h, C.admin.cookie, p, C.branchD);
  fillerInvoices = [];
  for (let i = 0; i < 10; i++) {
    fillerInvoices.push(await manualInvoice(h, C.admin.cookie, p, C.branchD));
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
  if (h) for (const fc of fillerClinics) await releaseLiveJobs(h.owner, fc.clinicId, fc.jobIds);
  if (redis) await clearRequestRateKeys(redis);
  if (h) await closeHarness(h);
  if (redis) await redis.quit();
});

describe("invoice PDF admission capacity and rollback (P11)", () => {
  it("answers 503 pdf_busy with Retry-After: 2 when the clinic's 10 slots are taken, leaving no key or supersession", async () => {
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
    const capBefore = await capacityCount(h.owner);
    const key = freshKey();

    const res = await requestPost(h, requestUrl(targetInvoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("pdf_busy");
    expect(res.headers["retry-after"]).toBe("2");
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual([]);
    expect(await capacityCount(h.owner)).toEqual(capBefore);
  });

  it("answers 503 pdf_busy with Retry-After: 2 when the 100 global slots are taken, rolling back key and tentative supersession", async () => {
    const existing = (await capacityCount(h.owner)).actual;
    let remaining = Math.max(0, 100 - existing);
    const created: { clinicId: string; jobIds: string[] }[] = [];
    try {
      while (remaining > 0) {
        // Lightweight owner-seeded clinic (matches pdf-admission-fixtures.mjs) avoids 10x Better Auth overhead.
        const fcId = randomUUID();
        await h.owner`INSERT INTO clinics (id, slug, name_ar, name_en, specialty, default_language, timezone,
          status, expires_at, max_users, max_branches, created_at, updated_at)
          VALUES (${fcId}, ${fcId}, 'عيادة', 'Filler Clinic', 'general', 'en', 'UTC',
            'active', now() + interval '1 day', 10, 10, now(), now())`;
        await h.owner`INSERT INTO branches (clinic_id, id, name_ar, name_en, is_active, created_at, updated_at)
          VALUES (${fcId}, ${fcId}, 'فرع', 'Main', true, now(), now())`;
        await h.owner`INSERT INTO patients (clinic_id, id, file_number, full_name, phone, birth_date, gender,
          registration_branch_id, status, created_at, updated_at)
          VALUES (${fcId}, ${fcId}, '1', 'Synthetic Filler', '+96500000000', '2000-01-01', 'male', ${fcId}, 'active', now(), now())`;
        const take = Math.min(10, remaining);
        const jobIds: string[] = [];
        for (let s = 1; s <= take; s++) {
          const invId = randomUUID();
          await h.owner`INSERT INTO invoices (clinic_id, id, branch_id, patient_id, year, number_seq, number,
            status, source, issued_at, currency, currency_exponent, subtotal_minor, discount_minor,
            tax_rate_bp, tax_minor, total_minor, created_by, created_at, updated_at)
            VALUES (${fcId}, ${invId}, ${fcId}, ${fcId}, 2026, ${s}, ${`F-${s}`},
              'issued', 'manual', now(), 'KWD', 3, 0, 0, 0, 0, 0, ${fcId}, now(), now())`;
          jobIds.push(
            await seedJob(h.owner, {
              clinicId: fcId,
              invoiceId: invId,
              version: 1,
              revision: `${RENDERER}:1:1:1`,
              status: "queued",
              slot: s,
            }),
          );
        }
        const entry = { clinicId: fcId, jobIds };
        created.push(entry);
        fillerClinics.push(entry);
        remaining -= take;
      }

      const capBefore = await capacityCount(h.owner);
      expect(capBefore.actual).toBe(100);
      const key = freshKey();
      const res = await requestPost(h, requestUrl(targetInvoice.id), {
        cookie: C.admin.cookie,
        idempotencyKey: key,
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe("pdf_busy");
      expect(res.headers["retry-after"]).toBe("2");
      expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
      expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual([]);
      expect(await capacityCount(h.owner)).toEqual(capBefore);
    } finally {
      for (const entry of created) {
        await releaseLiveJobs(h.owner, entry.clinicId, entry.jobIds);
      }
    }
  });

  it("rolls back both the key and the admitted job on an unrelated failure", async () => {
    const capBefore = await capacityCount(h.owner);
    const key = freshKey();
    const { result: res } = await traceTenantSql(
      h,
      () =>
        requestPost(h, requestUrl(targetInvoice.id), {
          cookie: C.admin.cookie,
          idempotencyKey: key,
        }),
      (text) => {
        if (/UPDATE clinic_idempotency_keys SET response/i.test(text)) {
          throw new Error("synthetic-fault-after-admit");
        }
      },
    );
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe("unknown");
    expect(await readKeyRows(h.owner, C.clinicId, C.admin.userId, key)).toEqual([]);
    expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual([]);
    expect(await capacityCount(h.owner)).toEqual(capBefore);
  });

  it("deduplicates a lost-response retry with the same key without admitting a second job", async () => {
    const key = freshKey();
    const first = await requestPost(h, requestUrl(targetInvoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(first.statusCode).toBe(202);
    const capAfterFirst = await capacityCount(h.owner);
    const jobsAfterFirst = await readJobRows(h.owner, C.clinicId, targetInvoice.id);
    expect(jobsAfterFirst).toHaveLength(1);

    const retry = await requestPost(h, requestUrl(targetInvoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: key,
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toStrictEqual({ status: "pending" });
    expect(await readJobRows(h.owner, C.clinicId, targetInvoice.id)).toEqual(jobsAfterFirst);
    expect(await capacityCount(h.owner)).toEqual(capAfterFirst);
  });
});

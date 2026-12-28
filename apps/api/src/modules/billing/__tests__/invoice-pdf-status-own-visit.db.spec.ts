import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeHarness, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { patientIn } from "../../medical/__tests__/medical-fixtures.ts";
import {
  auditSince,
  financeClinic,
  manualInvoice,
  serviceAppointment,
  setPrefixes,
  type FinanceClinic,
} from "./billing-fixtures.ts";
import {
  clearStatusRateKeys,
  openStatusHarness,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P3: own reach granted through a visit only (cancelled appointment + draft visit), Redis DB 5.
const REDIS_URL = redisDbUrl(5);
let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
});

beforeEach(async () => {
  await clearStatusRateKeys(redis);
});

afterAll(async () => {
  await clearStatusRateKeys(redis);
  await redis?.quit();
});

describe.each([
  ["off", false, 503],
  ["on", true, 200],
] as const)("invoice PDF status own reach via visit only (%s)", (_mode, enabled, allowedStatus) => {
  let h: Harness;
  let C: FinanceClinic;
  let visitOnlyInvoice: { id: string; number: string };
  let unrelatedInvoice: { id: string; number: string };

  beforeAll(async () => {
    h = await openStatusHarness(
      enabled ? { invoicePdfStatus: { rendererRevision: "test-v1" } } : {},
      { REDIS_URL },
    );
    const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
    C = await financeClinic(h, invalidate);
    await setPrefixes(h, C);

    const pVisitOnly = await patientIn(h, C, C.branchD);
    await serviceAppointment(h, C, pVisitOnly, "12:00", "cancelled");
    await h.owner`INSERT INTO visits (clinic_id, id, branch_id, patient_id, provider_membership_id,
      status, started_at, created_at, updated_at)
      VALUES (${C.clinicId}, ${randomUUID()}, ${C.branchD}, ${pVisitOnly}, ${C.doctor.memberId},
        'draft', now(), now(), now())`;
    visitOnlyInvoice = await manualInvoice(h, C.admin.cookie, pVisitOnly, C.branchD);

    const pUnrelated = await patientIn(h, C, C.branchD);
    unrelatedInvoice = await manualInvoice(h, C.admin.cookie, pUnrelated, C.branchD);
    await invalidate.clinicChanged(C.clinicId);
  });

  afterAll(() => closeHarness(h));

  it("allows a member with own reach via a visit even when the appointment is cancelled, and denies an unrelated patient", async () => {
    const since = new Date();
    const allowed = await statusGet(h, `/v1/invoices/${visitOnlyInvoice.id}/pdf/status`, {
      cookie: C.doctor.cookie,
    });
    expect(allowed.statusCode).toBe(allowedStatus);

    const denied = await statusGet(h, `/v1/invoices/${unrelatedInvoice.id}/pdf/status`, {
      cookie: C.doctor.cookie,
    });
    expect(denied.statusCode).toBe(404);
    expect(denied.json().code).toBe("not_found");

    const invoiceAudits = (await auditSince(h, C.clinicId, since)).filter(
      (row) => row["entity_type"] === "invoice",
    );
    expect(invoiceAudits).toEqual([]);
  });
});

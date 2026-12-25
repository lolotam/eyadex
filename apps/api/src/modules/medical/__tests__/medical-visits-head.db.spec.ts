import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  APP,
  closeHarness,
  openHarness,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { send } from "../../appointments/__tests__/scheduling-fixtures.ts";
import { traceTenantSql } from "../../billing/__tests__/invoice-pdf-request-fixtures.ts";
import { redisDbUrl, statusGet } from "../../billing/__tests__/invoice-pdf-status-fixtures.ts";
import { MEDICAL_PROFILE_CHANGES, PRESCRIPTION_PRINTS, VISIT_READS } from "../ports/tokens.ts";
import type { MedicalProfileChanges } from "../use-cases/medical-profile/medical-profile.ts";
import type { PrescriptionPrints } from "../use-cases/prescription-print/prescription-print.ts";
import type { VisitReads } from "../use-cases/visit-reads/visit-reads.ts";
import { medicalClinic, patientIn, startedVisit, type MedicalClinic } from "./medical-fixtures.ts";

// Issue #259: HEAD on medical read routes must answer empty 404 before guards, SQL, spies or audit.
const REDIS_URL = redisDbUrl(13);

let redis: Redis;
let h: Harness;
let clinic: MedicalClinic;
let patientId: string;
let visitId: string;

const countAudits = async (action?: string) => {
  const rows =
    action === undefined
      ? await h.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM audit_log WHERE clinic_id = ${clinic.clinicId}`
      : await h.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM audit_log
          WHERE clinic_id = ${clinic.clinicId} AND action = ${action}`;
  return rows[0]?.n ?? 0;
};

async function assertHeadRefused(url: string, action: string, spy: { mock: { calls: unknown[] } }) {
  const beforeTotal = await countAudits();
  const beforeAction = await countAudits(action);

  const { result: head, queries } = await traceTenantSql(h, () =>
    statusGet(h, url, { method: "HEAD", host: APP, cookie: clinic.doctor.cookie }),
  );
  expect(head.statusCode).toBe(404);
  expect(head.body).toBe("");
  expect(queries).toEqual([]);
  expect(spy.mock.calls).toHaveLength(0);
  expect(await countAudits()).toBe(beforeTotal);
  expect(await countAudits(action)).toBe(beforeAction);

  const anon = await traceTenantSql(h, () => statusGet(h, url, { method: "HEAD", host: APP }));
  expect(anon.result.statusCode).toBe(404);
  expect(anon.result.body).toBe("");
  expect(anon.queries).toEqual([]);

  const get = await statusGet(h, url, { method: "GET", host: APP, cookie: clinic.doctor.cookie });
  expect(get.statusCode).toBe(200);
  expect(spy.mock.calls).toHaveLength(1);
  expect(await countAudits(action)).toBe(beforeAction + 1);
}

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await redis.flushdb();
  h = await openHarness({ REDIS_URL }, true);
  clinic = await medicalClinic(h, h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR));
  patientId = await patientIn(h, clinic, clinic.branchD);
  visitId = await startedVisit(h, clinic.doctor.cookie, {
    patientId,
    branchId: clinic.branchD,
  });
  const note = await send(h, clinic.doctor.cookie, "PUT", `/v1/visits/${visitId}/note`, {
    complaint: "Synthetic complaint",
    examination: null,
    assessment: "Synthetic assessment",
    plan: "Rest",
  });
  expect(note.statusCode, note.body).toBe(200);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await redis.flushdb();
});

afterAll(async () => {
  await closeHarness(h);
  if (redis) {
    await redis.flushdb();
    await redis.quit();
  }
});

describe("medical profile and visits HEAD refusal (issue #259)", () => {
  it("refuses HEAD /v1/patients/:id/medical-profile without medical_profile.opened audit; GET succeeds once", async () => {
    const spy = vi.spyOn(h.app.get<MedicalProfileChanges>(MEDICAL_PROFILE_CHANGES), "open");
    await assertHeadRefused(
      `/v1/patients/${patientId}/medical-profile`,
      "medical_profile.opened",
      spy,
    );
  });

  it("refuses HEAD /v1/patients/:id/visits without visit.previews_listed audit; GET succeeds once", async () => {
    const spy = vi.spyOn(h.app.get<VisitReads>(VISIT_READS), "list");
    await assertHeadRefused(`/v1/patients/${patientId}/visits`, "visit.previews_listed", spy);
  });

  it("refuses HEAD /v1/visits/:id without visit.opened audit; GET succeeds once", async () => {
    const spy = vi.spyOn(h.app.get<VisitReads>(VISIT_READS), "open");
    await assertHeadRefused(`/v1/visits/${visitId}`, "visit.opened", spy);
  });

  it("refuses HEAD /v1/visits/:id/prescription/print without visit.prescription_printed audit; GET succeeds once", async () => {
    const spy = vi.spyOn(h.app.get<PrescriptionPrints>(PRESCRIPTION_PRINTS), "print");
    await assertHeadRefused(
      `/v1/visits/${visitId}/prescription/print`,
      "visit.prescription_printed",
      spy,
    );
  });
});

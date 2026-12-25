import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  APP,
  closeHarness,
  openHarness,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { traceTenantSql } from "../../billing/__tests__/invoice-pdf-request-fixtures.ts";
import { redisDbUrl, statusGet } from "../../billing/__tests__/invoice-pdf-status-fixtures.ts";
import { OPEN_PATIENT } from "../ports/tokens.ts";
import type { OpenPatient } from "../use-cases/open-patient/open-patient.ts";
import { filed, patientBody, patientsClinic } from "./patient-fixtures.ts";

// Issue #259: HEAD /v1/patients/:id must answer empty 404 before any guard, SQL, spy call or audit.
const REDIS_URL = redisDbUrl(12);

let redis: Redis;
let h: Harness;
let clinic: Awaited<ReturnType<typeof patientsClinic>>;
let patientId: string;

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

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await redis.flushdb();
  h = await openHarness({ REDIS_URL }, true);
  clinic = await patientsClinic(h);
  const created = await filed(h, clinic.admin.cookie, patientBody(clinic.branchD));
  patientId = created.id;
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

describe("patients HEAD refusal (issue #259)", () => {
  it("refuses HEAD /v1/patients/:id with empty 404, zero SQL, no spy call and no patient.opened audit; GET succeeds once", async () => {
    const opener = h.app.get<OpenPatient>(OPEN_PATIENT);
    const spy = vi.spyOn(opener, "open");
    const url = `/v1/patients/${patientId}`;

    const beforeTotal = await countAudits();
    const beforeAction = await countAudits("patient.opened");

    const { result: head, queries } = await traceTenantSql(h, () =>
      statusGet(h, url, { method: "HEAD", host: APP, cookie: clinic.admin.cookie }),
    );
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
    expect(queries).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    expect(await countAudits()).toBe(beforeTotal);
    expect(await countAudits("patient.opened")).toBe(beforeAction);

    const anon = await traceTenantSql(h, () => statusGet(h, url, { method: "HEAD", host: APP }));
    expect(anon.result.statusCode).toBe(404);
    expect(anon.result.body).toBe("");
    expect(anon.queries).toEqual([]);

    const get = await statusGet(h, url, { method: "GET", host: APP, cookie: clinic.admin.cookie });
    expect(get.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await countAudits("patient.opened")).toBe(beforeAction + 1);
  });
});

import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryBlobStore } from "../../../shared/blob/memory-blob-store.ts";
import {
  APP,
  closeHarness,
  openHarness,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AUTHORIZATION_INVALIDATOR, type AuthorizationInvalidator } from "../../identity/index.ts";
import { traceTenantSql } from "../../billing/__tests__/invoice-pdf-request-fixtures.ts";
import { redisDbUrl, statusGet } from "../../billing/__tests__/invoice-pdf-status-fixtures.ts";
import { ATTACHMENTS } from "../ports/tokens.ts";
import type { Attachments } from "../use-cases/attachments/attachments.ts";
import { filePart, pngBytes, uploaded } from "./attachment-fixtures.ts";
import { medicalClinic, patientIn, startedVisit, type MedicalClinic } from "./medical-fixtures.ts";

// Issue #259: HEAD on attachment routes must answer empty 404 before guards, SQL, blob reads or audit.
const REDIS_URL = redisDbUrl(14);
const blobs = new MemoryBlobStore();

let redis: Redis;
let h: Harness;
let clinic: MedicalClinic;
let patientId: string;
let attachmentId: string;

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
  h = await openHarness({ REDIS_URL }, true, { blobStore: blobs });
  clinic = await medicalClinic(h, h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR));
  patientId = await patientIn(h, clinic, clinic.branchD);
  await startedVisit(h, clinic.doctor.cookie, { patientId, branchId: clinic.branchD });
  attachmentId = await uploaded(h, clinic.doctor.cookie, patientId, [
    filePart("report.png", "image/png", pngBytes(128)),
  ]);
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

describe("attachments HEAD refusal (issue #259)", () => {
  it("refuses HEAD /v1/patients/:id/attachments with empty 404, zero SQL, no spy call and no attachment.listed audit; GET succeeds once", async () => {
    const spy = vi.spyOn(h.app.get<Attachments>(ATTACHMENTS), "list");
    const url = `/v1/patients/${patientId}/attachments`;
    const beforeTotal = await countAudits();
    const beforeAction = await countAudits("attachment.listed");

    const { result: head, queries } = await traceTenantSql(h, () =>
      statusGet(h, url, { method: "HEAD", host: APP, cookie: clinic.doctor.cookie }),
    );
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
    expect(queries).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    expect(await countAudits()).toBe(beforeTotal);
    expect(await countAudits("attachment.listed")).toBe(beforeAction);

    const anon = await traceTenantSql(h, () => statusGet(h, url, { method: "HEAD", host: APP }));
    expect(anon.result.statusCode).toBe(404);
    expect(anon.result.body).toBe("");
    expect(anon.queries).toEqual([]);

    const get = await statusGet(h, url, { method: "GET", host: APP, cookie: clinic.doctor.cookie });
    expect(get.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await countAudits("attachment.listed")).toBe(beforeAction + 1);
  });

  it("refuses HEAD /v1/attachments/:id with empty 404, zero SQL, no blob read and no attachment.downloaded audit; GET succeeds once", async () => {
    const useCaseSpy = vi.spyOn(h.app.get<Attachments>(ATTACHMENTS), "download");
    const blobSpy = vi.spyOn(blobs, "get");
    const url = `/v1/attachments/${attachmentId}`;
    const beforeTotal = await countAudits();
    const beforeAction = await countAudits("attachment.downloaded");

    const { result: head, queries } = await traceTenantSql(h, () =>
      statusGet(h, url, { method: "HEAD", host: APP, cookie: clinic.doctor.cookie }),
    );
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
    expect(queries).toEqual([]);
    expect(useCaseSpy).not.toHaveBeenCalled();
    expect(blobSpy).not.toHaveBeenCalled();
    expect(await countAudits()).toBe(beforeTotal);
    expect(await countAudits("attachment.downloaded")).toBe(beforeAction);

    const anon = await traceTenantSql(h, () => statusGet(h, url, { method: "HEAD", host: APP }));
    expect(anon.result.statusCode).toBe(404);
    expect(anon.result.body).toBe("");
    expect(anon.queries).toEqual([]);

    const get = await statusGet(h, url, { method: "GET", host: APP, cookie: clinic.doctor.cookie });
    expect(get.statusCode).toBe(200);
    expect(useCaseSpy).toHaveBeenCalledTimes(1);
    expect(blobSpy).toHaveBeenCalledTimes(1);
    expect(await countAudits("attachment.downloaded")).toBe(beforeAction + 1);
  });
});

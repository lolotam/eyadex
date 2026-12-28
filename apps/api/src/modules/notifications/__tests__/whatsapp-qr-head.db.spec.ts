import { WHATSAPP_RISK_VERSION } from "@eyadex/contracts/whatsapp";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  APP,
  call,
  closeHarness,
  openHarness,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { clinicWithMembers } from "../../identity/__tests__/access-fixtures.ts";
import { traceTenantSql } from "../../billing/__tests__/invoice-pdf-request-fixtures.ts";
import { redisDbUrl, statusGet } from "../../billing/__tests__/invoice-pdf-status-fixtures.ts";
import { WHATSAPP_LINK } from "../ports/tokens.ts";
import type { WhatsappLink } from "../use-cases/whatsapp-channel/whatsapp-link.ts";
import { FakeEvolution } from "./whatsapp-fake-evolution.ts";

// Issue #259: HEAD /v1/clinic/whatsapp/qr must answer empty 404 before any guard, SQL, Evolution
// API call, channel update or clinic.whatsapp_connected audit row.
const REDIS_URL = redisDbUrl(1);
const evolution = new FakeEvolution();

let redis: Redis;
let h: Harness;
let clinic: Awaited<ReturnType<typeof clinicWithMembers>>;

const rawChannelRow = async () => {
  const [row] = await h.owner<{ raw: string }[]>`
    SELECT row_to_json(c)::text AS raw FROM clinic_whatsapp_channels c
    WHERE c.clinic_id = ${clinic.admin.clinicId}`;
  return row?.raw;
};

const countAudits = async (action?: string) => {
  const rows =
    action === undefined
      ? await h.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM audit_log WHERE clinic_id = ${clinic.admin.clinicId}`
      : await h.owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM audit_log
          WHERE clinic_id = ${clinic.admin.clinicId} AND action = ${action}`;
  return rows[0]?.n ?? 0;
};

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await redis.flushdb();
  h = await openHarness({ REDIS_URL }, true, { evolutionApi: evolution });
  clinic = await clinicWithMembers(h);
  const connected = await call(h, {
    method: "POST",
    url: "/v1/clinic/whatsapp/connect",
    host: APP,
    cookie: clinic.admin.cookie,
    body: { acceptRisk: true, riskVersion: WHATSAPP_RISK_VERSION },
  });
  expect(connected.statusCode, connected.body).toBe(200);
  // Scan the fake instance so the GET control flips pending -> connected and writes the audit row.
  evolution.scan(`eyadex-${clinic.admin.clinicId}`);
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

describe("WhatsApp QR HEAD refusal (issue #259)", () => {
  it("refuses HEAD /v1/clinic/whatsapp/qr with empty 404, zero SQL, no Evolution call, unchanged row and no audit; GET connects once", async () => {
    const linkSpy = vi.spyOn(h.app.get<WhatsappLink>(WHATSAPP_LINK), "refresh");
    const stateSpy = vi.spyOn(evolution, "connectionState");
    const ownerSpy = vi.spyOn(evolution, "ownerLast4");
    const beforeRow = await rawChannelRow();
    expect(beforeRow).toBeDefined();
    const beforeTotal = await countAudits();
    const beforeConnected = await countAudits("clinic.whatsapp_connected");
    const url = "/v1/clinic/whatsapp/qr";

    const { result: head, queries } = await traceTenantSql(h, () =>
      statusGet(h, url, { method: "HEAD", host: APP, cookie: clinic.admin.cookie }),
    );
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
    expect(queries).toEqual([]);
    expect(linkSpy).not.toHaveBeenCalled();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(ownerSpy).not.toHaveBeenCalled();
    expect(await rawChannelRow()).toBe(beforeRow);
    expect(await countAudits()).toBe(beforeTotal);
    expect(await countAudits("clinic.whatsapp_connected")).toBe(beforeConnected);

    const anon = await traceTenantSql(h, () => statusGet(h, url, { method: "HEAD", host: APP }));
    expect(anon.result.statusCode).toBe(404);
    expect(anon.result.body).toBe("");
    expect(anon.queries).toEqual([]);

    const get = await statusGet(h, url, { method: "GET", host: APP, cookie: clinic.admin.cookie });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ status: "connected", qrDataUrl: null });
    expect(linkSpy).toHaveBeenCalledTimes(1);
    expect(stateSpy).toHaveBeenCalledTimes(1);
    expect(ownerSpy).toHaveBeenCalledTimes(1);
    expect(await rawChannelRow()).not.toBe(beforeRow);
    expect(await countAudits("clinic.whatsapp_connected")).toBe(beforeConnected + 1);
  });
});

import { randomBytes } from "node:crypto";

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
import { FINANCE_SETTINGS, PUBLIC_INVOICE_LINKS } from "../ports/tokens.ts";
import type { PublicInvoiceLinks } from "../use-cases/public-link/public-link.ts";
import type { ClinicFinanceSettings } from "../use-cases/settings/settings.ts";
import { financeClinic, type FinanceClinic } from "./billing-fixtures.ts";
import { traceTenantSql } from "./invoice-pdf-request-fixtures.ts";
import { redisDbUrl, statusGet } from "./invoice-pdf-status-fixtures.ts";

// Issue #259: HEAD on /v1/clinic/logo and /v1/public/invoices/:token must answer empty 404 before
// guards, SQL or blob reads. On the public invoice route, today's PublicRateLimitGuard finds no
// HEAD rule and throws 500 unknown.
const REDIS_URL = redisDbUrl(15);
const blobs = new MemoryBlobStore();
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("synthetic-logo-bytes"),
]);

let redis: Redis;
let h: Harness;
let clinic: FinanceClinic;

const countAudits = async () => {
  const [row] = await h.owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_log WHERE clinic_id = ${clinic.clinicId}`;
  return row?.n ?? 0;
};

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await redis.flushdb();
  h = await openHarness({ REDIS_URL }, true, { blobStore: blobs });
  clinic = await financeClinic(h, h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR));
  const upload = await h.app.inject({
    method: "PUT",
    url: "/v1/clinic/logo",
    headers: {
      host: new URL(APP).host,
      origin: APP,
      cookie: clinic.admin.cookie,
      "content-type": "image/png",
    },
    payload: PNG,
  });
  expect(upload.statusCode, upload.body).toBe(200);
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

describe("billing logo and public invoice HEAD refusal (issue #259)", () => {
  it("refuses HEAD /v1/clinic/logo with empty 404, zero SQL, no blob read and no audit; GET succeeds once", async () => {
    const settingsSpy = vi.spyOn(h.app.get<ClinicFinanceSettings>(FINANCE_SETTINGS), "logo");
    const blobSpy = vi.spyOn(blobs, "get");
    const beforeAudits = await countAudits();

    const { result: head, queries } = await traceTenantSql(h, () =>
      statusGet(h, "/v1/clinic/logo", { method: "HEAD", host: APP, cookie: clinic.doctor.cookie }),
    );
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
    expect(queries).toEqual([]);
    expect(settingsSpy).not.toHaveBeenCalled();
    expect(blobSpy).not.toHaveBeenCalled();
    expect(await countAudits()).toBe(beforeAudits);

    const anon = await traceTenantSql(h, () =>
      statusGet(h, "/v1/clinic/logo", { method: "HEAD", host: APP }),
    );
    expect(anon.result.statusCode).toBe(404);
    expect(anon.result.body).toBe("");
    expect(anon.queries).toEqual([]);

    const get = await statusGet(h, "/v1/clinic/logo", {
      method: "GET",
      host: APP,
      cookie: clinic.doctor.cookie,
    });
    expect(get.statusCode).toBe(200);
    expect(get.rawPayload.equals(PNG)).toBe(true);
    expect(settingsSpy).toHaveBeenCalledTimes(1);
    expect(blobSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses HEAD /v1/public/invoices/:token with empty 404, zero SQL and no spy call; GET answers 404 invoice_link_expired", async () => {
    const token = randomBytes(32).toString("base64url");
    const url = `/v1/public/invoices/${token}`;
    const linksSpy = vi.spyOn(h.app.get<PublicInvoiceLinks>(PUBLIC_INVOICE_LINKS), "open");

    const { result: head, queries } = await traceTenantSql(h, () =>
      statusGet(h, url, { method: "HEAD", host: APP }),
    );
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
    expect(queries).toEqual([]);
    expect(linksSpy).not.toHaveBeenCalled();

    const get = await statusGet(h, url, { method: "GET", host: APP });
    expect(get.statusCode).toBe(404);
    expect(get.json().code).toBe("invoice_link_expired");
    expect(linksSpy).toHaveBeenCalledTimes(1);
  });
});

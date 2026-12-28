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
  clearInvoiceJobs,
  clearStatusRateKeys,
  openStatusHarness,
  readGeneration,
  redisDbUrl,
  seedCompleteBundle,
  seedJob,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P5: uses Redis logical database 2 to avoid cross-file limiter interference.
const REDIS_URL = redisDbUrl(2);
const RENDERER = "test-v1";
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };
let redis: Redis;

const gen = () =>
  readGeneration(h.owner, RENDERER, {
    clinicId: C.clinicId,
    branchId: C.branchD,
    patientId,
    invoiceId: invoice.id,
  });

const getStatus = (
  id = invoice.id,
  query = "",
  payload?: string,
  extraHeaders?: Record<string, string>,
) =>
  statusGet(h, `/v1/invoices/${id}/pdf/status${query}`, {
    cookie: C.admin.cookie,
    ...(payload === undefined
      ? {}
      : { payload, headers: { "content-type": "application/json", ...extraHeaders } }),
    ...(payload === undefined && extraHeaders !== undefined ? { headers: extraHeaders } : {}),
  });

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  await clearStatusRateKeys(redis);
  h = await openStatusHarness({ invoicePdfStatus: { rendererRevision: RENDERER } }, { REDIS_URL });
  const invalidate = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, invalidate);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  await clearStatusRateKeys(redis);
});

afterAll(async () => {
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  await clearStatusRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

describe("invoice PDF status evidence rules (P5)", () => {
  it("proves the complete bundle fixture writes exact matching rows before trusting assertions", async () => {
    const g = await gen();
    const seeded = await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...g,
    });
    const [row] = await h.owner`
      SELECT j.status, j.ready_until = a.expires_at AS mirrored,
             a.state AS "artifactState", u.state AS "uploadState",
             u.attempt = j.attempt AS "attemptOk", u.fence = j.fence AS "fenceOk",
             u.writer_stopped_at IS NOT NULL AS stopped
      FROM invoice_pdf_jobs j
      JOIN invoice_pdf_artifacts a ON a.clinic_id = j.clinic_id AND a.job_id = j.id
      JOIN invoice_pdf_upload_attempts u ON u.clinic_id = j.clinic_id AND u.job_id = j.id AND u.id = a.upload_id
      WHERE j.clinic_id = ${C.clinicId} AND j.id = ${seeded.jobId}`;
    expect(row).toEqual({
      status: "ready",
      mirrored: true,
      artifactState: "ready",
      uploadState: "published",
      attemptOk: true,
      fenceOk: true,
      stopped: true,
    });
  });

  it("answers request_required when no job exists", async () => {
    const res = await getStatus();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ status: "request_required" });
  });

  it.each(["queued", "running", "retry_wait"] as const)(
    "answers pending for live %s job",
    async (status) => {
      await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        ...(await gen()),
        status,
      });
      const res = await getStatus();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toStrictEqual({ status: "pending" });
    },
  );

  it("answers ready for a complete valid bundle and normalizes uppercase UUIDs", async () => {
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...(await gen()),
    });
    const res = await getStatus(invoice.id.toUpperCase());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ status: "ready" });
    expect(res.headers["retry-after"]).toBeUndefined();
  });

  it("answers 503 pdf_render_failed for a ready job with no artifact", async () => {
    const g = await gen();
    await seedJob(h.owner, { clinicId: C.clinicId, invoiceId: invoice.id, ...g, status: "ready" });
    const res = await getStatus();
    expect([res.statusCode, res.json().code, res.json().details]).toEqual([
      503,
      "pdf_render_failed",
      undefined,
    ]);
  });

  it.each([
    ["artifact expired", { artifactState: "expired" as const }],
    ["upload not published", { uploadState: "uploaded" as const }],
    ["upload attempt mismatch", { uploadAttempt: 2 }],
    ["upload fence mismatch", { uploadFence: 2 }],
    ["writer_stopped_at null", { writerStopped: false }],
    ["ready_until differs by 1us", { readyUntilOffsetMicros: 1 }],
  ])("answers 503 pdf_render_failed when %s", async (_label, overrides) => {
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...(await gen()),
      ...overrides,
    });
    const res = await getStatus();
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("pdf_render_failed");
    expect(res.json().details).toBeUndefined();
  });

  it("answers request_required when a ready job is past its deadline", async () => {
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...(await gen()),
      status: "ready",
      readyUntilSql: "clock_timestamp() - interval '1 second'",
    });
    const res = await getStatus();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ status: "request_required" });
  });

  it.each(["failed", "cancelled"] as const)(
    "answers %s for terminal job of the exact generation",
    async (status) => {
      await seedJob(h.owner, {
        clinicId: C.clinicId,
        invoiceId: invoice.id,
        ...(await gen()),
        status,
      });
      const res = await getStatus();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toStrictEqual({ status });
    },
  );

  it("answers request_required for superseded job and residual ready artifact behind terminal job", async () => {
    const g = await gen();
    const seeded = await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...g,
    });
    await h.owner`UPDATE invoice_pdf_jobs SET status = 'superseded', ready_until = NULL,
      error_code = 'superseded' WHERE clinic_id = ${C.clinicId} AND id = ${seeded.jobId}`;
    const res = await getStatus();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ status: "request_required" });
  });

  it("answers request_required for a job of another version or another render revision", async () => {
    const g = await gen();
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: g.version + 1,
      revision: g.revision,
    });
    expect((await getStatus()).json()).toStrictEqual({ status: "request_required" });
    await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
    const parts = g.revision.split(":");
    await seedCompleteBundle(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      version: g.version,
      revision: `${parts[0]}:${Number(parts[1]) + 1}:${parts[2]}:${parts[3]}`,
    });
    expect((await getStatus()).json()).toStrictEqual({ status: "request_required" });
  });

  it("picks the newest non-live row by created_at even if an older row has a newer updated_at", async () => {
    const g = await gen();
    const olderId = await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...g,
      status: "failed",
    });
    await seedJob(h.owner, {
      clinicId: C.clinicId,
      invoiceId: invoice.id,
      ...g,
      status: "cancelled",
    });
    // Touching the older row advances its updated_at via 0078's clock trigger while created_at stays older.
    // created_at is immutable under 0077's invoice_pdf_job_guard, so an id DESC tie-break cannot be seeded.
    await h.owner`UPDATE invoice_pdf_jobs SET error_code = 'superseded'
      WHERE clinic_id = ${C.clinicId} AND id = ${olderId}`;
    const res = await getStatus();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual({ status: "cancelled" });
  });

  it("matches render revisions with counters above 2^53 exactly", async () => {
    const big = "9007199254740993";
    const [orig] = await h.owner<{ rev: string }[]>`
      SELECT pdf_display_revision::text AS rev FROM patients WHERE clinic_id = ${C.clinicId} AND id = ${patientId}`;
    await h.owner.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE patients DISABLE TRIGGER patients_pdf_display_revision");
      await tx`UPDATE patients SET pdf_display_revision = ${big}::bigint
        WHERE clinic_id = ${C.clinicId} AND id = ${patientId}`;
      await tx.unsafe("ALTER TABLE patients ENABLE TRIGGER patients_pdf_display_revision");
    });
    try {
      const g = await gen();
      expect(g.revision.endsWith(`:${big}`)).toBe(true);
      await seedCompleteBundle(h.owner, { clinicId: C.clinicId, invoiceId: invoice.id, ...g });
      expect((await getStatus()).json()).toStrictEqual({ status: "ready" });
    } finally {
      await h.owner.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE patients DISABLE TRIGGER patients_pdf_display_revision");
        await tx`UPDATE patients SET pdf_display_revision = ${orig!.rev}::bigint
          WHERE clinic_id = ${C.clinicId} AND id = ${patientId}`;
        await tx.unsafe("ALTER TABLE patients ENABLE TRIGGER patients_pdf_display_revision");
      });
    }
  });

  it("rejects non-empty query string and GET body with 400 validation without echoing input", async () => {
    const query = await getStatus(invoice.id, "?secretKey=secretVal");
    expect(query.statusCode).toBe(400);
    expect(query.json().code).toBe("validation");
    expect(query.body).not.toContain("secretKey");
    expect(query.body).not.toContain("secretVal");

    const body = await getStatus(invoice.id, "", '{"extra":"echoed"}');
    expect(body.statusCode).toBe(400);
    expect(body.json().code).toBe("validation");
    expect(body.body).not.toContain("echoed");

    // Chunked GET body (transfer-encoding without content-length) must also be refused before reading.
    const chunked = await getStatus(invoice.id, "", undefined, {
      "transfer-encoding": "chunked",
    });
    expect(chunked.statusCode).toBe(400);
    expect(chunked.json().code).toBe("validation");
  });
});

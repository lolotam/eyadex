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
  clearInvoiceJobs,
  clearStatusRateKeys,
  openStatusHarness,
  readGeneration,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// P5: pins that artifactReady requires count(*) = 1 across ALL artifacts of the job (not just one
// ready artifact). Isolated on Redis logical DB 8.
const REDIS_URL = redisDbUrl(8);
const RENDERER = "test-v1";
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };
let redis: Redis;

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

describe("invoice PDF status multi-artifact evidence (P5)", () => {
  it("answers 503 pdf_render_failed when a ready job also has a second expired artifact", async () => {
    const g = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    // Create two upload attempts on one job, then insert the expired artifact BEFORE the ready one
    // so invoice_pdf_one_ready and invoice_pdf_artifact_lifecycle stay enabled throughout.
    const jobId = randomUUID();
    const readyUploadId = randomUUID();
    const expiredUploadId = randomUUID();
    const readyArtifactId = randomUUID();
    const expiredArtifactId = randomUUID();
    await h.owner`INSERT INTO invoice_pdf_jobs
      (clinic_id, id, invoice_id, invoice_version, render_revision, status, attempt, retry_count,
       fence, clinic_slot, created_at, updated_at)
      VALUES (${C.clinicId}, ${jobId}, ${invoice.id}, ${g.version}, ${g.revision},
        'queued', 0, 0, 0, 1, clock_timestamp(), clock_timestamp())`;
    await h.owner`UPDATE invoice_pdf_jobs SET status = 'running', attempt = 1, fence = 1,
      lease_token = ${randomUUID()}, lease_until = clock_timestamp() + interval '30 seconds',
      deadline_at = clock_timestamp() + interval '60 seconds'
      WHERE clinic_id = ${C.clinicId} AND id = ${jobId}`;
    await h.owner`INSERT INTO invoice_pdf_upload_attempts
      (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
      VALUES (${C.clinicId}, ${readyUploadId}, ${jobId}, 1, 1, 'allocated',
        ${`clinic/${C.clinicId}/invoice-pdfs/${jobId}/${readyUploadId}`},
        clock_timestamp() + interval '20 seconds', clock_timestamp(), clock_timestamp())`;
    await h.owner.begin(async (tx) => {
      await tx.unsafe(
        "ALTER TABLE invoice_pdf_upload_attempts DISABLE TRIGGER invoice_pdf_upload_guard",
      );
      await tx`INSERT INTO invoice_pdf_upload_attempts
        (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
        VALUES (${C.clinicId}, ${expiredUploadId}, ${jobId}, 2, 1, 'allocated',
          ${`clinic/${C.clinicId}/invoice-pdfs/${jobId}/${expiredUploadId}`},
          clock_timestamp() + interval '20 seconds', clock_timestamp(), clock_timestamp())`;
      await tx.unsafe(
        "ALTER TABLE invoice_pdf_upload_attempts ENABLE TRIGGER invoice_pdf_upload_guard",
      );
    });
    await h.owner`INSERT INTO invoice_pdf_artifacts
      (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
      VALUES (${C.clinicId}, ${expiredArtifactId}, ${jobId}, ${expiredUploadId}, 'ready', 1, 1024,
        clock_timestamp(), clock_timestamp() + interval '24 hours')`;
    await h.owner`UPDATE invoice_pdf_artifacts SET state = 'expired'
      WHERE clinic_id = ${C.clinicId} AND id = ${expiredArtifactId}`;
    await h.owner`INSERT INTO invoice_pdf_artifacts
      (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
      VALUES (${C.clinicId}, ${readyArtifactId}, ${jobId}, ${readyUploadId}, 'ready', 1, 2048,
        clock_timestamp(), clock_timestamp() + interval '24 hours')`;
    await h.owner`UPDATE invoice_pdf_jobs SET status = 'ready', clinic_slot = NULL,
      lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
      ready_until = (SELECT a.expires_at FROM invoice_pdf_artifacts a
        WHERE a.clinic_id = ${C.clinicId} AND a.id = ${readyArtifactId})
      WHERE clinic_id = ${C.clinicId} AND id = ${jobId}`;
    await h.owner`UPDATE invoice_pdf_upload_attempts SET state = 'published', writer_stopped_at = now()
      WHERE clinic_id = ${C.clinicId} AND id IN (${readyUploadId}, ${expiredUploadId})`;

    const rows = await h.owner<{ state: string }[]>`
      SELECT state FROM invoice_pdf_artifacts
      WHERE clinic_id = ${C.clinicId} AND job_id = ${jobId}
      ORDER BY state`;
    expect(rows.map((r) => r.state)).toEqual(["expired", "ready"]);

    const res = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("pdf_render_failed");
    expect(res.json().details).toBeUndefined();
  });
});

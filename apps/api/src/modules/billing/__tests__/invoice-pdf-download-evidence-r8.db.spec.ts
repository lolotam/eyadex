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
  clearDownloadRateKeys,
  createDownloadObjects,
  downloadGet,
  downloadUrl,
  expectRefusalNoDocument,
  openDownloadHarness,
  pdfOpenAuditsSince,
  streamOf,
} from "./invoice-pdf-download-fixtures.ts";
import { pdfObjectKey } from "./invoice-pdf-object-fixtures.ts";
import {
  clearRequestRateKeys,
  freshKey,
  requestPost,
  requestUrl,
} from "./invoice-pdf-request-fixtures.ts";
import {
  clearInvoiceJobs,
  clearStatusRateKeys,
  readGeneration,
  redisDbUrl,
  statusGet,
} from "./invoice-pdf-status-fixtures.ts";

// Round 8, Guards 1 & 2 (PA2b / X1): a job with one complete ready artifact PLUS a second expired
// artifact of the same job must fail `artifactReady` (count(*) = 1) on download, status, and request.
const REDIS_URL = redisDbUrl(10);
const RENDERER = "c2-r8-ev-v1";
let redis: Redis;
let h: Harness;
let C: FinanceClinic;
let patientId: string;
let invoice: { id: string; number: string };
const store = createDownloadObjects(() => streamOf(Buffer.from("%PDF-1.7\n"), 9));

beforeAll(async () => {
  redis = new Redis(REDIS_URL);
  h = await openDownloadHarness(
    {
      invoicePdfDownload: { rendererRevision: RENDERER, objects: store.objects },
      invoicePdfStatus: { rendererRevision: RENDERER },
      invoicePdfRequest: { rendererRevision: RENDERER },
    },
    { REDIS_URL },
  );
  const inv = h.app.get<AuthorizationInvalidator>(AUTHORIZATION_INVALIDATOR);
  C = await financeClinic(h, inv);
  await setPrefixes(h, C);
  patientId = await patientIn(h, C, C.branchD);
  invoice = await manualInvoice(h, C.admin.cookie, patientId, C.branchD);
});

beforeEach(async () => {
  store.calls.length = 0;
  await clearDownloadRateKeys(redis);
  await clearStatusRateKeys(redis);
  await clearRequestRateKeys(redis);
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
});

afterAll(async () => {
  // The seeded job and its two artifacts do not outlive the file.
  await clearInvoiceJobs(h.owner, C.clinicId, invoice.id);
  await clearDownloadRateKeys(redis);
  await clearStatusRateKeys(redis);
  await clearRequestRateKeys(redis);
  await closeHarness(h);
  await redis?.quit();
});

/** Seeds one job with a complete ready artifact (attempt 2, fence 2) and a second expired artifact (attempt 1, fence 1), all triggers enabled. */
async function seedTwoArtifactBundle(version: number, revision: string) {
  const jobId = randomUUID();
  const upload1 = randomUUID();
  const upload2 = randomUUID();
  const artifact1 = randomUUID();
  const artifact2 = randomUUID();

  await h.owner`INSERT INTO invoice_pdf_jobs
    (clinic_id, id, invoice_id, invoice_version, render_revision, status, attempt, retry_count, fence,
     clinic_slot, created_at, updated_at)
    VALUES (${C.clinicId}, ${jobId}, ${invoice.id}, ${version}, ${revision},
      'queued', 0, 0, 0, 1, clock_timestamp(), clock_timestamp())`;
  await h.owner`UPDATE invoice_pdf_jobs SET status = 'running', attempt = 1, fence = 1,
    lease_token = ${randomUUID()}, lease_until = clock_timestamp() + interval '30 seconds',
    deadline_at = clock_timestamp() + interval '60 seconds'
    WHERE clinic_id = ${C.clinicId} AND id = ${jobId}`;
  await h.owner`INSERT INTO invoice_pdf_upload_attempts
    (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
    VALUES (${C.clinicId}, ${upload1}, ${jobId}, 1, 1, 'allocated',
      ${pdfObjectKey(C.clinicId, jobId, upload1)}, clock_timestamp() + interval '20 seconds',
      clock_timestamp(), clock_timestamp())`;
  await h.owner`INSERT INTO invoice_pdf_artifacts
    (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
    VALUES (${C.clinicId}, ${artifact1}, ${jobId}, ${upload1}, 'ready', 1, 512,
      clock_timestamp(), clock_timestamp() + interval '24 hours')`;
  // Retire the first artifact before creating the second ready artifact (`invoice_pdf_one_ready`).
  await h.owner`UPDATE invoice_pdf_artifacts SET state = 'expired'
    WHERE clinic_id = ${C.clinicId} AND id = ${artifact1}`;
  await h.owner`UPDATE invoice_pdf_upload_attempts SET state = 'published', writer_stopped_at = clock_timestamp()
    WHERE clinic_id = ${C.clinicId} AND id = ${upload1}`;

  await h.owner`UPDATE invoice_pdf_jobs SET status = 'retry_wait', retry_count = 1,
    lease_token = NULL, lease_until = NULL, deadline_at = NULL,
    next_attempt_at = clock_timestamp() + interval '30 seconds', error_code = 'lease_expired'
    WHERE clinic_id = ${C.clinicId} AND id = ${jobId}`;
  await h.owner`UPDATE invoice_pdf_jobs SET status = 'running', attempt = 2, fence = 2,
    lease_token = ${randomUUID()}, lease_until = clock_timestamp() + interval '30 seconds',
    deadline_at = clock_timestamp() + interval '60 seconds', next_attempt_at = NULL
    WHERE clinic_id = ${C.clinicId} AND id = ${jobId}`;
  await h.owner`INSERT INTO invoice_pdf_upload_attempts
    (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
    VALUES (${C.clinicId}, ${upload2}, ${jobId}, 2, 2, 'allocated',
      ${pdfObjectKey(C.clinicId, jobId, upload2)}, clock_timestamp() + interval '20 seconds',
      clock_timestamp(), clock_timestamp())`;
  await h.owner`INSERT INTO invoice_pdf_artifacts
    (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
    VALUES (${C.clinicId}, ${artifact2}, ${jobId}, ${upload2}, 'ready', 1, 512,
      clock_timestamp(), clock_timestamp() + interval '24 hours')`;
  await h.owner`UPDATE invoice_pdf_jobs SET status = 'ready', clinic_slot = NULL,
    lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
    ready_until = (SELECT a.expires_at FROM invoice_pdf_artifacts a
      WHERE a.clinic_id = ${C.clinicId} AND a.id = ${artifact2})
    WHERE clinic_id = ${C.clinicId} AND id = ${jobId}`;
  await h.owner`UPDATE invoice_pdf_upload_attempts SET state = 'published', writer_stopped_at = clock_timestamp()
    WHERE clinic_id = ${C.clinicId} AND id = ${upload2}`;

  const [counts] = await h.owner<{ total: number; ready: number }[]>`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE state = 'ready')::int AS ready
      FROM invoice_pdf_artifacts
     WHERE clinic_id = ${C.clinicId} AND job_id = ${jobId}`;
  expect(counts).toEqual({ total: 2, ready: 1 });
  return { jobId, artifact1, artifact2 };
}

describe("Round 8 Guards 1 & 2: two-artifact job fails artifactReady count (PA2b / X1)", () => {
  it("refuses download GET, status GET, and request POST with 503 pdf_render_failed when a job has two artifacts", async () => {
    const gen = await readGeneration(h.owner, RENDERER, {
      clinicId: C.clinicId,
      branchId: C.branchD,
      patientId,
      invoiceId: invoice.id,
    });
    await seedTwoArtifactBundle(gen.version, gen.revision);
    const since = new Date();

    const dl = await downloadGet(h, downloadUrl(invoice.id), { cookie: C.admin.cookie });
    expectRefusalNoDocument(dl, 503, "pdf_render_failed");
    expect(dl.json()["details"]).toBeUndefined();
    expect(store.calls).toEqual([]);

    const st = await statusGet(h, `/v1/invoices/${invoice.id}/pdf/status`, {
      cookie: C.admin.cookie,
    });
    expect(st.statusCode).toBe(503);
    expect(st.json()["code"]).toBe("pdf_render_failed");
    expect(st.json()["details"]).toBeUndefined();

    const req = await requestPost(h, requestUrl(invoice.id), {
      cookie: C.admin.cookie,
      idempotencyKey: freshKey(),
    });
    expect(req.statusCode).toBe(503);
    expect(req.json()["code"]).toBe("pdf_render_failed");
    expect(req.json()["details"]).toBeUndefined();

    expect(await pdfOpenAuditsSince(h, C.clinicId, since)).toEqual([]);
  });
});

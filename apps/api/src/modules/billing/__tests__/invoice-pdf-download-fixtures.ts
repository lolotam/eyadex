import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import { fieldCipherFromEnv } from "@eyadex/secrets";
import type { Redis } from "ioredis";
import type { Sql } from "postgres";
import { expect } from "vitest";

import type { AppDependencies } from "../../../app.ts";
import { MEDICAL_KEYS, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";
import type { InvoicePdfDownloadRuntime } from "../ports/invoice-pdf-download.ts";
import type { InvoicePdfObject, InvoicePdfObjects } from "../ports/invoice-pdf-objects.ts";
import {
  buildSealedObject,
  createDeferred,
  makePdfBytes,
  pdfObjectKey,
} from "./invoice-pdf-object-fixtures.ts";
import { openStatusHarness, seedJob, statusGet } from "./invoice-pdf-status-fixtures.ts";

export { createDeferred, makePdfBytes, pdfObjectKey };

/** Awaits a barrier promise with a hard bound so a stalled request fails fast with a named reason. */
export async function waitFor<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const downloadUrl = (invoiceId: string) => `/v1/invoices/${invoiceId}/pdf`;

export const downloadGet = (
  h: Harness,
  url: string,
  options: {
    cookie?: string | undefined;
    host?: string | undefined;
    method?: "GET" | "HEAD";
    payload?: string;
    headers?: Record<string, string>;
  } = {},
) => statusGet(h, url, options);

/** Opens a full clinic harness with optional PR C2 `invoicePdfDownload` runtime without editing PR A fixtures. */
export async function openDownloadHarness(
  deps: Partial<Pick<AppDependencies, "invoicePdf">> & {
    readonly invoicePdfStatus?: { readonly rendererRevision: string };
    readonly invoicePdfRequest?: { readonly rendererRevision: string };
    readonly invoicePdfDownload?: InvoicePdfDownloadRuntime;
  } = {},
  env: Record<string, string> = {},
): Promise<Harness> {
  return openStatusHarness(deps as Parameters<typeof openStatusHarness>[0], env);
}

/** Creates an in-memory counting `InvoicePdfObjects` double that records every GET key and signal. */
export function createDownloadObjects(
  responder: (
    key: string,
    signal: AbortSignal,
    callIndex: number,
  ) => Promise<InvoicePdfObject> | InvoicePdfObject,
) {
  const calls: Array<{ readonly key: string; readonly signal: AbortSignal }> = [];
  const objects: InvoicePdfObjects = {
    async get(key, signal) {
      const index = calls.length;
      calls.push({ key, signal });
      return responder(key, signal, index);
    },
  };
  return { objects, calls };
}

export function streamOf(
  ciphertext: Buffer,
  storedLength = ciphertext.byteLength,
): InvoicePdfObject {
  return { source: Readable.from([ciphertext]), storedLength };
}

/** Builds a real sealed PDF using the test harness's `MEDICAL_KEYS` ring and PR C1's fixture builder. */
export async function buildHarnessSealedPdf(
  clinicId: string,
  jobId: string,
  uploadId: string,
  plain: Uint8Array,
) {
  const cipher = fieldCipherFromEnv({ ...MEDICAL_KEYS });
  return buildSealedObject(cipher, clinicId, jobId, uploadId, plain);
}

export interface SeedDownloadBundleResult {
  readonly jobId: string;
  readonly uploadId: string;
  readonly artifactId: string;
  readonly storageKey: string;
}

/** Seeds a complete ledger bundle. Move deadlines afterwards with `shiftBundleExpiry`. */
export async function seedDownloadBundle(
  owner: Sql,
  input: {
    readonly clinicId: string;
    readonly invoiceId: string;
    readonly version: number;
    readonly revision: string;
    readonly byteLength?: number;
    readonly cipherKeyVersion?: number;
    readonly attempt?: number;
    readonly fence?: number;
    readonly uploadAttempt?: number;
    readonly uploadFence?: number;
    readonly uploadState?: "allocated" | "unknown" | "uploaded" | "published";
    readonly writerStopped?: boolean;
    readonly artifactState?: "ready" | "expired";
    readonly readyUntilOffsetMicros?: number;
  },
): Promise<SeedDownloadBundleResult> {
  const attempt = input.attempt ?? 1;
  const fence = input.fence ?? 1;
  const uploadId = randomUUID();
  const artifactId = randomUUID();
  const byteLength = input.byteLength ?? 1024;
  const cipherKeyVersion = input.cipherKeyVersion ?? 1;
  const jobId = await seedJob(owner, {
    clinicId: input.clinicId,
    invoiceId: input.invoiceId,
    version: input.version,
    revision: input.revision,
    status: "running",
    attempt,
    fence,
  });
  const storageKey = pdfObjectKey(input.clinicId, jobId, uploadId);
  await owner`INSERT INTO invoice_pdf_upload_attempts
    (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
    VALUES (${input.clinicId}, ${uploadId}, ${jobId}, ${attempt}, ${fence}, 'allocated',
      ${storageKey}, clock_timestamp() + interval '20 seconds', clock_timestamp(), clock_timestamp())`;
  await owner`INSERT INTO invoice_pdf_artifacts
    (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
    VALUES (${input.clinicId}, ${artifactId}, ${jobId}, ${uploadId}, 'ready', ${cipherKeyVersion},
      ${byteLength}, clock_timestamp(), clock_timestamp() + interval '24 hours')`;
  const offset = input.readyUntilOffsetMicros ?? 0;
  await owner.unsafe(
    `UPDATE invoice_pdf_jobs SET status = 'ready', clinic_slot = NULL,
      lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
      ready_until = (SELECT a.expires_at FROM invoice_pdf_artifacts a
        WHERE a.clinic_id = $1 AND a.id = $2) + ($3 * interval '1 microsecond')
      WHERE clinic_id = $1 AND id = $4`,
    [input.clinicId, artifactId, offset, jobId],
  );
  const uploadState = input.uploadState ?? "published";
  const writerStopped = input.writerStopped ?? true;
  await owner`UPDATE invoice_pdf_upload_attempts SET state = ${uploadState},
    writer_stopped_at = ${writerStopped ? new Date() : null}
    WHERE clinic_id = ${input.clinicId} AND id = ${uploadId}`;
  if (input.uploadAttempt !== undefined || input.uploadFence !== undefined) {
    await owner`UPDATE invoice_pdf_upload_attempts SET
      attempt = ${input.uploadAttempt ?? attempt},
      fence = ${input.uploadFence ?? fence}
      WHERE clinic_id = ${input.clinicId} AND id = ${uploadId}`;
  }
  if (input.artifactState === "expired") {
    await owner`UPDATE invoice_pdf_artifacts SET state = 'expired'
      WHERE clinic_id = ${input.clinicId} AND id = ${artifactId}`;
  }
  return { jobId, uploadId, artifactId, storageKey };
}

export {
  bumpTrackedRevision,
  expireRunningLease,
  shiftBundleExpiry,
} from "./invoice-pdf-download-seeds.ts";

export async function listDownloadRateKeys(redis: Redis): Promise<string[]> {
  return redis.keys("eyadex:rl:*invoice-pdf-download*");
}

export async function clearDownloadRateKeys(redis: Redis): Promise<void> {
  const keys = await listDownloadRateKeys(redis);
  if (keys.length > 0) await redis.del(...keys);
}

export async function pdfOpenAuditsSince(h: Harness, clinicId: string, since: Date) {
  return h.owner<
    Array<{
      id: string;
      actor_user_id: string;
      action: string;
      category: string;
      entity_type: string;
      entity_id: string;
      branch_id: string;
      details: Record<string, unknown>;
    }>
  >`SELECT id, actor_user_id, action, category, entity_type, entity_id, branch_id, details
      FROM audit_log
     WHERE clinic_id = ${clinicId} AND created_at >= ${since}
       AND entity_type = 'invoice' AND action = 'invoice.pdf_opened'
     ORDER BY created_at, id`;
}

/** Asserts that an HTTP refusal carries no PDF headers, no redirect, and the security headers. */
export function expectRefusalNoDocument(
  res: {
    statusCode: number;
    headers: Record<string, unknown>;
    json: () => Record<string, unknown>;
  },
  expectedStatus: number,
  expectedCode: string,
  options: { expectNoRetryAfter?: boolean } = {},
) {
  expect(res.statusCode).toBe(expectedStatus);
  expect(res.json()["code"]).toBe(expectedCode);
  expect(String(res.headers["content-type"] ?? "")).not.toContain("application/pdf");
  expect(res.headers["content-disposition"]).toBeUndefined();
  expect(res.headers["location"]).toBeUndefined();
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  if (options.expectNoRetryAfter !== false) {
    expect(res.headers["retry-after"]).toBeUndefined();
  }
}

/** Asserts a 200 binary PDF response has every §7 header and exact bytes. */
export function expectPdfDownloadHeaders(
  res: { statusCode: number; headers: Record<string, unknown>; rawPayload: Buffer },
  invoiceNumber: string,
  expectedBytes: Buffer,
) {
  expect(res.statusCode).toBe(200);
  expect(res.headers["content-type"]).toBe("application/pdf");
  expect(res.headers["content-disposition"]).toBe(`inline; filename="${invoiceNumber}.pdf"`);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(Number(res.headers["content-length"])).toBe(expectedBytes.byteLength);
  expect(res.rawPayload.equals(expectedBytes)).toBe(true);
}

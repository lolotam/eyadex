import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";

import { createLogger } from "@eyadex/observability";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Redis } from "ioredis";
import postgres, { type Sql } from "postgres";

import { createApp, type AppDependencies } from "../../../app.ts";
import { API_LOG_EVENTS } from "../../../shared/log-events.ts";
import {
  APP,
  MEDICAL_KEYS,
  type Harness,
} from "../../identity/auth/__tests__/auth-http-harness.ts";
import { AREA_AUTH, type AreaAuth } from "../../identity/index.ts";

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set — see CI db job`);
  return value;
};

/** Opens a full clinic API harness supporting optional invoicePdfStatus and invoicePdf overrides. */
export async function openStatusHarness(
  deps: Partial<Pick<AppDependencies, "invoicePdf">> & {
    readonly invoicePdfStatus?: { readonly rendererRevision: string };
  } = {},
  env: Record<string, string> = {},
): Promise<Harness> {
  Object.assign(process.env, {
    APP_URL: APP,
    PLATFORM_URL: "https://platform.eyadex.test",
    AUTH_DATABASE_URL: required("EYADEX_TEST_AUTH_URL"),
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    TRUST_PROXY_HOPS: "0",
    REDIS_URL: required("EYADEX_TEST_REDIS_URL"),
    DATABASE_URL: required("EYADEX_TEST_APP_URL"),
    PLATFORM_DATABASE_URL: required("EYADEX_TEST_PLATFORM_URL"),
    OUTBOX_SEAL_KEY: randomBytes(32).toString("base64"),
    MAIL_PROVIDER_SEAL_KEY: randomBytes(32).toString("base64"),
    ...MEDICAL_KEYS,
    ...env,
  });
  const owner = postgres(required("EYADEX_TEST_OWNER_URL"), {
    max: 2,
    onnotice: () => undefined,
  });
  const logs: string[] = [];
  const sink = new Writable({
    write: (chunk, _e, done) => {
      logs.push(String(chunk));
      done();
    },
  });
  const app: NestFastifyApplication = await createApp(
    {
      mountAuth: true,
      mountPlatform: true,
      mountInvitations: true,
      mountClinic: true,
      ...deps,
    },
    { logger: createLogger("info", { destination: sink, events: API_LOG_EVENTS }) },
  );
  await app.getHttpAdapter().getInstance().ready();
  return { app, areaAuth: app.get<AreaAuth>(AREA_AUTH), owner, logs };
}

export const statusGet = (
  h: Harness,
  url: string,
  options: {
    cookie?: string | undefined;
    host?: string | undefined;
    method?: "GET" | "HEAD";
    payload?: string;
    headers?: Record<string, string>;
  } = {},
) => {
  const host = options.host ?? APP;
  return h.app.inject({
    method: options.method ?? "GET",
    url,
    headers: {
      host: new URL(host).host,
      origin: host,
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...options.headers,
    },
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
};

export interface GenerationInfo {
  readonly version: number;
  readonly revision: string;
}

export async function readGeneration(
  owner: Sql,
  rendererRevision: string,
  ids: { clinicId: string; branchId: string; patientId: string; invoiceId: string },
): Promise<GenerationInfo> {
  const [row] = await owner<
    {
      version: number;
      clinic_rev: string;
      branch_rev: string;
      patient_rev: string;
    }[]
  >`SELECT i.version,
      c.pdf_display_revision::text AS clinic_rev,
      b.pdf_display_revision::text AS branch_rev,
      p.pdf_display_revision::text AS patient_rev
    FROM invoices i
    JOIN clinics c ON c.id = i.clinic_id
    JOIN branches b ON b.clinic_id = i.clinic_id AND b.id = ${ids.branchId}
    JOIN patients p ON p.clinic_id = i.clinic_id AND p.id = ${ids.patientId}
    WHERE i.clinic_id = ${ids.clinicId} AND i.id = ${ids.invoiceId}`;
  if (!row) throw new Error(`invoice ${ids.invoiceId} not found`);
  return {
    version: row.version,
    revision: `${rendererRevision}:${row.clinic_rev}:${row.branch_rev}:${row.patient_rev}`,
  };
}

export async function clearInvoiceJobs(owner: Sql, clinicId: string, invoiceId: string) {
  await owner.begin(async (tx) => {
    for (const [table, trigger] of [
      ["invoice_pdf_jobs", "invoice_pdf_job_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_lifecycle"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_cleanup_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_deleted"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_deleted"],
    ] as const)
      await tx.unsafe(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    await tx`DELETE FROM invoice_pdf_artifacts WHERE clinic_id = ${clinicId} AND job_id IN
      (SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${clinicId} AND invoice_id = ${invoiceId})`;
    await tx`DELETE FROM invoice_pdf_upload_attempts WHERE clinic_id = ${clinicId} AND job_id IN
      (SELECT id FROM invoice_pdf_jobs WHERE clinic_id = ${clinicId} AND invoice_id = ${invoiceId})`;
    await tx`DELETE FROM invoice_pdf_jobs WHERE clinic_id = ${clinicId} AND invoice_id = ${invoiceId}`;
    for (const [table, trigger] of [
      ["invoice_pdf_jobs", "invoice_pdf_job_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_lifecycle"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_cleanup_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_deleted"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_deleted"],
    ] as const)
      await tx.unsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  });
}

export async function seedJob(
  owner: Sql,
  input: {
    clinicId: string;
    invoiceId: string;
    version: number;
    revision: string;
    status:
      | "queued"
      | "running"
      | "retry_wait"
      | "ready"
      | "failed"
      | "cancelled"
      | "superseded"
      | "expired";
    slot?: number;
    attempt?: number;
    fence?: number;
    readyUntilSql?: string;
  },
): Promise<string> {
  const jobId = randomUUID();
  const slot = input.slot ?? 1;
  const attempt = input.attempt ?? 1;
  const fence = input.fence ?? 1;
  await owner`INSERT INTO invoice_pdf_jobs
    (clinic_id, id, invoice_id, invoice_version, render_revision, status, attempt, retry_count, fence,
     clinic_slot, created_at, updated_at)
    VALUES (${input.clinicId}, ${jobId}, ${input.invoiceId}, ${input.version}, ${input.revision},
      'queued', 0, 0, 0, ${slot}, clock_timestamp(), clock_timestamp())`;
  if (input.status === "queued") return jobId;
  if (input.status === "running" || input.status === "retry_wait" || input.status === "ready") {
    await owner`UPDATE invoice_pdf_jobs SET status = 'running', attempt = ${attempt}, fence = ${fence},
      lease_token = ${randomUUID()}, lease_until = clock_timestamp() + interval '30 seconds',
      deadline_at = clock_timestamp() + interval '60 seconds'
      WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
    if (input.status === "running") return jobId;
    if (input.status === "retry_wait") {
      await owner`UPDATE invoice_pdf_jobs SET status = 'retry_wait', retry_count = 1,
        lease_token = NULL, lease_until = NULL, deadline_at = NULL,
        next_attempt_at = clock_timestamp() + interval '30 seconds', error_code = 'lease_expired'
        WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
      return jobId;
    }
    const readyExpr = input.readyUntilSql ?? "clock_timestamp() + interval '24 hours'";
    await owner.unsafe(
      `UPDATE invoice_pdf_jobs SET status = 'ready', clinic_slot = NULL,
        lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
        ready_until = ${readyExpr} WHERE clinic_id = $1 AND id = $2`,
      [input.clinicId, jobId],
    );
    return jobId;
  }
  const errorCode =
    input.status === "cancelled" || input.status === "superseded" ? input.status : null;
  await owner`UPDATE invoice_pdf_jobs SET status = ${input.status}, clinic_slot = NULL,
    lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
    ready_until = NULL, error_code = ${errorCode}
    WHERE clinic_id = ${input.clinicId} AND id = ${jobId}`;
  return jobId;
}

export async function seedCompleteBundle(
  owner: Sql,
  input: {
    clinicId: string;
    invoiceId: string;
    version: number;
    revision: string;
    attempt?: number;
    fence?: number;
    uploadAttempt?: number;
    uploadFence?: number;
    uploadState?: "allocated" | "unknown" | "uploaded" | "published";
    writerStopped?: boolean;
    artifactState?: "ready" | "expired";
    readyUntilOffsetMicros?: number;
  },
): Promise<{ jobId: string; uploadId: string; artifactId: string }> {
  const attempt = input.attempt ?? 1;
  const fence = input.fence ?? 1;
  const uploadId = randomUUID();
  const artifactId = randomUUID();
  const jobId = await seedJob(owner, {
    clinicId: input.clinicId,
    invoiceId: input.invoiceId,
    version: input.version,
    revision: input.revision,
    status: "running",
    attempt,
    fence,
  });
  await owner`INSERT INTO invoice_pdf_upload_attempts
    (clinic_id, id, job_id, attempt, fence, state, storage_key, upload_deadline_at, created_at, updated_at)
    VALUES (${input.clinicId}, ${uploadId}, ${jobId}, ${attempt}, ${fence}, 'allocated',
      ${`clinic/${input.clinicId}/invoice-pdfs/${jobId}/${uploadId}`},
      clock_timestamp() + interval '20 seconds', clock_timestamp(), clock_timestamp())`;
  await owner`INSERT INTO invoice_pdf_artifacts
    (clinic_id, id, job_id, upload_id, state, cipher_key_version, byte_length, published_at, expires_at)
    VALUES (${input.clinicId}, ${artifactId}, ${jobId}, ${uploadId}, 'ready', 1, 2048,
      clock_timestamp(), clock_timestamp() + interval '24 hours')`;
  const [artifact] = await owner<{ expires_at: string }[]>`
    SELECT expires_at::text FROM invoice_pdf_artifacts WHERE clinic_id = ${input.clinicId} AND id = ${artifactId}`;
  const offset = input.readyUntilOffsetMicros ?? 0;
  await owner.unsafe(
    `UPDATE invoice_pdf_jobs SET status = 'ready', clinic_slot = NULL,
      lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
      ready_until = $1::timestamptz + ($2 * interval '1 microsecond')
      WHERE clinic_id = $3 AND id = $4`,
    [artifact!.expires_at, offset, input.clinicId, jobId],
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
  return { jobId, uploadId, artifactId };
}

export async function listStatusRateKeys(redis: Redis): Promise<string[]> {
  return redis.keys("eyadex:rl:*invoice-pdf-status*");
}

export async function clearStatusRateKeys(redis: Redis): Promise<void> {
  const keys = await listStatusRateKeys(redis);
  if (keys.length > 0) await redis.del(...keys);
}

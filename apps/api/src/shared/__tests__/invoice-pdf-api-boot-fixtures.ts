import { Writable } from "node:stream";

import type { Database, Tx } from "@eyadex/db";
import { ConfigurationError, createLogger } from "@eyadex/observability";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Redis } from "ioredis";
import { expect } from "vitest";

import { API_LOG_EVENTS } from "../log-events.ts";
import type { LoopbackS3Store } from "../blob/__tests__/s3-invoice-pdf-objects-fixture.ts";

export const PDF_ENV_KEYS = [
  "INVOICE_PDFS_ENABLED",
  "INVOICE_PDF_RENDERER_REVISION",
  "INVOICE_PDF_READ_S3_ENDPOINT",
  "INVOICE_PDF_READ_S3_BUCKET",
  "INVOICE_PDF_READ_S3_REGION",
  "INVOICE_PDF_READ_S3_ACCESS_KEY",
  "INVOICE_PDF_READ_S3_SECRET_KEY",
  "MEDICAL_BLOB_S3_ENDPOINT",
  "MEDICAL_BLOB_S3_BUCKET",
  "MEDICAL_BLOB_S3_REGION",
  "MEDICAL_BLOB_S3_ACCESS_KEY",
  "MEDICAL_BLOB_S3_SECRET_KEY",
  "FINANCE_EXPORT_BLOB_S3_ENDPOINT",
  "FINANCE_EXPORT_BLOB_S3_BUCKET",
  "FINANCE_EXPORT_BLOB_S3_REGION",
  "FINANCE_EXPORT_BLOB_S3_ACCESS_KEY",
  "FINANCE_EXPORT_BLOB_S3_SECRET_KEY",
  "INVOICE_PDF_BLOB_S3_ENDPOINT",
  "INVOICE_PDF_BLOB_S3_BUCKET",
  "INVOICE_PDF_LOGO_S3_ENDPOINT",
  "INVOICE_PDF_LOGO_S3_BUCKET",
] as const;

export const LEDGER_RELATIONS = [
  "invoice_pdf_jobs",
  "invoice_pdf_upload_attempts",
  "invoice_pdf_artifacts",
  "pdf_display_revision",
] as const;

export function captureApiLogs() {
  const lines: Record<string, unknown>[] = [];
  const raw: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, done) {
      const text = String(chunk);
      for (const line of text.split("\n").filter(Boolean)) {
        raw.push(line);
        const { time: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
        lines.push(rest);
      }
      done();
    },
  });
  return {
    lines,
    raw,
    logger: createLogger("info", { destination, events: API_LOG_EVENTS }),
  };
}

// NestFastifyApplication types close() without arguments; the signal is the same method's argument.
export const closeWith = (target: NestFastifyApplication, signal: string): Promise<void> =>
  (target.close as (signal?: string) => Promise<void>)(signal);

export function loopbackPdfEnv(
  store: LoopbackS3Store,
  rendererRevision = "typst-boot-v1",
): NodeJS.ProcessEnv {
  return {
    INVOICE_PDFS_ENABLED: "true",
    INVOICE_PDF_RENDERER_REVISION: rendererRevision,
    INVOICE_PDF_READ_S3_ENDPOINT: store.endpoint,
    INVOICE_PDF_READ_S3_BUCKET: store.bucket,
    INVOICE_PDF_READ_S3_REGION: store.region,
    INVOICE_PDF_READ_S3_ACCESS_KEY: store.readerAccessKey,
    INVOICE_PDF_READ_S3_SECRET_KEY: store.readerSecretKey,
  };
}

export function expectApiConfigVars(
  caught: unknown,
  variables: readonly string[],
  forbidden: readonly string[] = [],
): ConfigurationError {
  expect(caught).toBeInstanceOf(ConfigurationError);
  const error = caught as ConfigurationError;
  expect(error.name).toBe("ConfigurationError");
  expect(error.variables).toEqual(variables);
  expect(error.message).toBe(
    `Invalid API configuration: ${variables.join(", ")} — see .env.example`,
  );
  expect(error.cause).toBeUndefined();
  for (const item of forbidden) {
    expect(error.message).not.toContain(item);
  }
  return error;
}

export async function expectBootStopped(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("invoice_pdf_boot_stopped");
}

function sqlTextOf(query: unknown): string {
  if (typeof query === "string") return query;
  if (query && typeof query === "object" && "queryChunks" in query) {
    const chunks = (query as { queryChunks: unknown[] }).queryChunks;
    return chunks
      .map((chunk) => {
        if (typeof chunk === "string") return chunk;
        if (chunk && typeof chunk === "object" && "value" in chunk) {
          const value = (chunk as { value: unknown }).value;
          return Array.isArray(value) ? value.join("") : String(value);
        }
        return "";
      })
      .join("");
  }
  return "";
}

/** Traces every query executed inside both `withTenant` and `withNoTenant` on the app's DATABASE. */
export async function traceAllDatabaseSql<T>(
  db: Database,
  run: () => Promise<T>,
): Promise<{
  readonly result: T;
  readonly tenantCalls: number;
  readonly noTenantCalls: number;
  readonly queries: readonly string[];
}> {
  const originalTenant = db.withTenant;
  const originalNoTenant = db.withNoTenant;
  const queries: string[] = [];
  let tenantCalls = 0;
  let noTenantCalls = 0;
  const wrapTx = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return (query: unknown) => {
            queries.push(sqlTextOf(query));
            return target.execute(query as Parameters<Tx["execute"]>[0]);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  (db as { withTenant: Database["withTenant"] }).withTenant = <U>(
    clinicId: string,
    fn: (tx: Tx) => Promise<U>,
  ) => {
    tenantCalls += 1;
    return originalTenant.call(db, clinicId, (tx: Tx) => fn(wrapTx(tx))) as Promise<U>;
  };
  (db as { withNoTenant: Database["withNoTenant"] }).withNoTenant = <U>(
    fn: (tx: Tx) => Promise<U>,
  ) => {
    noTenantCalls += 1;
    return originalNoTenant.call(db, (tx: Tx) => fn(wrapTx(tx))) as Promise<U>;
  };
  try {
    const result = await run();
    return { result, tenantCalls, noTenantCalls, queries };
  } finally {
    (db as { withTenant: Database["withTenant"] }).withTenant = originalTenant;
    (db as { withNoTenant: Database["withNoTenant"] }).withNoTenant = originalNoTenant;
  }
}

export async function listAllPdfRateKeys(redis: Redis): Promise<string[]> {
  const [status, request, download] = await Promise.all([
    redis.keys("eyadex:rl:*invoice-pdf-status*"),
    redis.keys("eyadex:rl:*invoice-pdf-request*"),
    redis.keys("eyadex:rl:*invoice-pdf-download*"),
  ]);
  return [...status, ...request, ...download];
}

export async function clearAllPdfRateKeys(redis: Redis): Promise<void> {
  const keys = await listAllPdfRateKeys(redis);
  if (keys.length > 0) await redis.del(...keys);
}

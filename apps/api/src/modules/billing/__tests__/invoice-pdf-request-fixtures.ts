import { randomUUID } from "node:crypto";
import net from "node:net";

import type { Database, Tx } from "@eyadex/db";
import type { Redis } from "ioredis";
import postgres, { type Sql } from "postgres";
import { expect } from "vitest";

import { DATABASE } from "../../../shared/database.provider.ts";
import { APP, type Harness } from "../../identity/auth/__tests__/auth-http-harness.ts";

export const requestUrl = (invoiceId: string) => `/v1/invoices/${invoiceId}/pdf`;

export const freshKey = () => `k-${randomUUID()}`;

export const requestPost = (
  h: Harness,
  url: string,
  options: {
    cookie?: string | undefined;
    host?: string | undefined;
    idempotencyKey?: string | undefined;
    payload?: string | Record<string, unknown> | unknown[];
    headers?: Record<string, string>;
    contentType?: string | undefined;
  } = {},
) => {
  const host = options.host ?? APP;
  const headers: Record<string, string> = {
    host: new URL(host).host,
    origin: host,
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.idempotencyKey === undefined ? {} : { "idempotency-key": options.idempotencyKey }),
    ...(options.contentType === undefined ? { "content-type": "application/json" } : {}),
    ...options.headers,
  };
  if (options.contentType !== undefined && options.contentType !== "") {
    headers["content-type"] = options.contentType;
  }
  const payload = options.payload !== undefined ? options.payload : "{}";
  return h.app.inject({
    method: "POST",
    url,
    headers,
    payload,
  });
};

export interface RawHttpResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly json: () => Record<string, unknown>;
}

/** Sends exact raw HTTP/1.1 header lines so duplicate Idempotency-Key fields reach rawHeaders intact. */
export async function rawHttpPost(
  port: number,
  path: string,
  headerLines: readonly [string, string][],
  body = "{}",
  hostHeader = new URL(APP).host,
): Promise<RawHttpResponse> {
  const payload = Buffer.from(body, "utf8");
  const lines = [
    `POST ${path} HTTP/1.1`,
    `Host: ${hostHeader}`,
    `Origin: ${APP}`,
    `Content-Type: application/json`,
    `Content-Length: ${payload.byteLength}`,
    `Connection: close`,
    ...headerLines.map(([name, value]) => `${name}: ${value}`),
    "",
    "",
  ];
  const raw = await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(lines.join("\r\n"));
      socket.write(payload);
    });
    socket.setTimeout(5_000, () => {
      socket.destroy(new Error("rawHttpPost timed out waiting for response"));
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
  const split = raw.indexOf("\r\n\r\n");
  const head = split === -1 ? raw : raw.slice(0, split);
  const resBody = split === -1 ? "" : raw.slice(split + 4);
  const [statusLine, ...rawHeaderLines] = head.split("\r\n");
  const statusCode = Number(statusLine?.split(" ")[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const line of rawHeaderLines) {
    const colon = line.indexOf(":");
    if (colon !== -1)
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return {
    statusCode,
    headers,
    body: resBody,
    json: () => JSON.parse(resBody) as Record<string, unknown>,
  };
}

export async function listRequestRateKeys(redis: Redis): Promise<string[]> {
  return redis.keys("eyadex:rl:*invoice-pdf-request*");
}

export async function clearRequestRateKeys(redis: Redis): Promise<void> {
  const keys = await listRequestRateKeys(redis);
  if (keys.length > 0) await redis.del(...keys);
}

export async function readKeyRows(owner: Sql, clinicId: string, userId: string, key?: string) {
  const scope = `invoice:pdf:${userId}`;
  if (key !== undefined) {
    return owner<{ id: string; key: string; scope: string; response: unknown }[]>`
      SELECT id, key, scope, response FROM clinic_idempotency_keys
      WHERE clinic_id = ${clinicId} AND scope = ${scope} AND key = ${key}`;
  }
  return owner<{ id: string; key: string; scope: string; response: unknown }[]>`
    SELECT id, key, scope, response FROM clinic_idempotency_keys
    WHERE clinic_id = ${clinicId} AND scope = ${scope}`;
}

export interface JobRow {
  readonly id: string;
  readonly invoiceVersion: number;
  readonly renderRevision: string;
  readonly status: string;
  readonly fence: string;
  readonly clinicSlot: number | null;
  readonly leaseToken: string | null;
  readonly cleanupDueAt: string | null;
  readonly errorCode: string | null;
}

export async function readJobRows(
  owner: Sql,
  clinicId: string,
  invoiceId: string,
): Promise<JobRow[]> {
  return owner<JobRow[]>`
    SELECT id, invoice_version AS "invoiceVersion", render_revision AS "renderRevision",
      status, fence::text AS fence, clinic_slot AS "clinicSlot", lease_token AS "leaseToken",
      cleanup_due_at::text AS "cleanupDueAt", error_code AS "errorCode"
    FROM invoice_pdf_jobs
    WHERE clinic_id = ${clinicId} AND invoice_id = ${invoiceId}
    ORDER BY created_at, id`;
}

export async function countPdfOrInvoiceAudits(owner: Sql, clinicId: string, since: Date) {
  const [row] = await owner<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_log
    WHERE clinic_id = ${clinicId} AND created_at >= ${since}
      AND (category = 'patient_access' OR entity_type = 'invoice')`;
  return row?.n ?? 0;
}

export function expectNoPdfHeaders(headers: Record<string, unknown>) {
  expect(headers["content-type"]).not.toBe("application/pdf");
  expect(headers["content-disposition"]).toBeUndefined();
}

export async function capacityCount(owner: Sql): Promise<{ admitted: number; actual: number }> {
  const [row] = await owner<{ admitted: number; actual: number }[]>`
    SELECT admitted,
      (SELECT count(*)::int FROM invoice_pdf_jobs WHERE status IN ('queued','running','retry_wait')) AS actual
    FROM invoice_pdf_capacity`;
  return row ?? { admitted: 0, actual: 0 };
}

export async function releaseLiveJobs(owner: Sql, clinicId: string, jobIds?: readonly string[]) {
  if (jobIds && jobIds.length === 0) return;
  if (jobIds) {
    await owner`UPDATE invoice_pdf_jobs SET status = 'cancelled', clinic_slot = NULL,
      lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
      ready_until = NULL, cleanup_due_at = clock_timestamp(), error_code = 'cancelled'
      WHERE clinic_id = ${clinicId} AND id = ANY(${jobIds as string[]}::uuid[])
        AND status IN ('queued','running','retry_wait')`;
    return;
  }
  await owner`UPDATE invoice_pdf_jobs SET status = 'cancelled', clinic_slot = NULL,
    lease_token = NULL, lease_until = NULL, deadline_at = NULL, next_attempt_at = NULL,
    ready_until = NULL, cleanup_due_at = clock_timestamp(), error_code = 'cancelled'
    WHERE clinic_id = ${clinicId} AND status IN ('queued','running','retry_wait')`;
}

export function sqlTextOf(query: unknown): string {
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

export async function traceTenantSql<T>(
  h: Harness,
  run: () => Promise<T>,
  onExecute?: (sqlText: string, count: number) => void,
): Promise<{ result: T; queries: string[] }> {
  const db = h.app.get<Database>(DATABASE);
  const original = db.withTenant;
  const queries: string[] = [];
  (db as { withTenant: Database["withTenant"] }).withTenant = <R>(
    clinicId: string,
    fn: (tx: Tx) => Promise<R>,
  ): Promise<R> =>
    original.call(db, clinicId, (tx: Tx) => {
      const proxy = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "execute") {
            return (query: unknown) => {
              const text = sqlTextOf(query);
              queries.push(text);
              onExecute?.(text, queries.length);
              return target.execute(query as Parameters<Tx["execute"]>[0]);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return fn(proxy);
    }) as Promise<R>;
  try {
    const result = await run();
    return { result, queries };
  } finally {
    (db as { withTenant: Database["withTenant"] }).withTenant = original;
  }
}

export function openAsyncOwner(): Sql {
  const url = process.env["EYADEX_TEST_OWNER_URL"];
  if (!url) throw new Error("EYADEX_TEST_OWNER_URL is not set");
  return postgres(url, { max: 2, onnotice: () => undefined });
}

/** Polls pg_stat_activity until a backend waits on a lock held by the given pid. */
export async function waitForBlockedByPid(
  owner: Sql,
  blockerPid: number,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await owner<{ waiting: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))
      ) AS waiting`;
    if (row?.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`no backend waited on pid ${blockerPid} within ${timeoutMs}ms`);
}

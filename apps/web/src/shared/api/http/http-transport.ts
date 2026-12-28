import type { z } from "zod";
import { ApiError } from "../api-error";
import { errorFromResponse } from "./http-errors";
import { readPdf } from "./http-pdf-download";

/** Same origin only (ADR-0004): the proxy routes `/api` on each area's host to the API. */
const BASE = "/api";

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type QueryValue = string | number | boolean | null | undefined;

export type RequestOptions<S extends z.ZodTypeAny> = {
  /** The API's response schema; every answer is checked against it before it is mapped. */
  schema: S;
  body?: unknown;
  /** A multipart body (attachments); sent as is, the browser sets its boundary. */
  form?: FormData;
  query?: Record<string, QueryValue>;
  idempotencyKey?: string;
  /** Optimistic concurrency (invoices): sent as `If-Match`. */
  ifMatch?: number;
  /** A raw file body (the clinic logo), sent with its own Content-Type. */
  blob?: Blob;
  /**
   * Ends the call when aborted. An aborted call rejects with the signal's reason, never an `ApiError`,
   * and its answer, were one to arrive, is not returned.
   */
  signal?: AbortSignal | undefined;
};

export type Transport = {
  send<S extends z.ZodTypeAny>(
    method: Method,
    path: string,
    options: RequestOptions<S>,
  ): Promise<z.infer<S>>;
  /** For answers with no body (204) or whose body is not needed. */
  sendEmpty(
    method: Method,
    path: string,
    options?: Omit<RequestOptions<z.ZodTypeAny>, "schema">,
  ): Promise<void>;
  /** A file answer (attachment download): the bytes as a Blob. */
  download(path: string): Promise<Blob>;
  /**
   * A PDF document answer (the invoice PDF, ADR-0044): `application/pdf` only, 1…5,242,880 bytes, read
   * under the caller's signal and cut at the limit. Any other body is `unknown`, with no byte kept.
   */
  downloadPdf(path: string, signal?: AbortSignal): Promise<Blob>;
};

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();

/** Called when the session is gone (a 401 on `/v1`, or no session at all). Returns unsubscribe. */
export function onUnauthorized(listener: Listener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export function notifyUnauthorized(): void {
  for (const listener of unauthorizedListeners) listener();
}

/** Why an aborted call ends: the reason its signal carries. Undefined while the signal is live or absent. */
const abortReason = (signal: AbortSignal | undefined): unknown =>
  signal?.aborted ? signal.reason : undefined;

/** The seconds of a `Retry-After` that names a delay; a date, other text or no header gives none. */
function retryAfterOf(response: Response): number | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

const reportedDrift = new Set<string>();

/** Drift detector: one log per route, with field paths and issue codes only — never values. */
function reportDrift(label: string, error: z.ZodError): void {
  if (reportedDrift.has(label)) return;
  reportedDrift.add(label);
  const issues = error.issues.map((issue) => `${issue.path.join(".") || "(root)"}:${issue.code}`);
  console.error(`[api] response does not match the API schema: ${label}`, issues);
}

function urlOf(path: string, query?: Record<string, QueryValue>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === null || value === undefined || value === "") continue;
    params.set(key, String(value));
  }
  const search = params.toString();
  return `${BASE}${path}${search ? `?${search}` : ""}`;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function createTransport(fetchImpl: typeof fetch = (...args) => fetch(...args)): Transport {
  async function raw(
    method: Method,
    path: string,
    options: Omit<RequestOptions<z.ZodTypeAny>, "schema">,
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = options.idempotencyKey;
    if (options.ifMatch !== undefined) headers["If-Match"] = String(options.ifMatch);
    if (options.blob !== undefined) {
      headers["Content-Type"] = options.blob.type || "application/octet-stream";
    }
    let response: Response;
    try {
      response = await fetchImpl(urlOf(path, options.query), {
        method,
        headers,
        credentials: "same-origin",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        ...(options.form !== undefined ? { body: options.form } : {}),
        ...(options.blob !== undefined ? { body: options.blob } : {}),
      });
    } catch {
      throw abortReason(options.signal) ?? new ApiError("unknown");
    }
    const body = await readJson(response);
    if (!response.ok) {
      if (response.status === 401 && path.startsWith("/v1/")) notifyUnauthorized();
      throw errorFromResponse(response.status, body, retryAfterOf(response));
    }
    // An answer that landed as its caller aborted is not returned: the call ended with the signal.
    if (options.signal?.aborted) throw options.signal.reason;
    return body;
  }

  return {
    async send(method, path, options) {
      const body = await raw(method, path, options);
      const parsed = options.schema.safeParse(body);
      if (!parsed.success) {
        reportDrift(`${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")}`, parsed.error);
        throw new ApiError("unknown");
      }
      return parsed.data;
    },
    async sendEmpty(method, path, options = {}) {
      await raw(method, path, options);
    },
    async download(path) {
      let response: Response;
      try {
        response = await fetchImpl(urlOf(path), { method: "GET", credentials: "same-origin" });
      } catch {
        throw new ApiError("unknown");
      }
      if (!response.ok) {
        if (response.status === 401) notifyUnauthorized();
        throw errorFromResponse(response.status, await readJson(response));
      }
      return response.blob();
    },
    async downloadPdf(path, signal) {
      let response: Response;
      try {
        response = await fetchImpl(urlOf(path), {
          method: "GET",
          credentials: "same-origin",
          ...(signal === undefined ? {} : { signal }),
        });
      } catch {
        throw abortReason(signal) ?? new ApiError("unknown");
      }
      if (!response.ok) {
        if (response.status === 401) notifyUnauthorized();
        throw errorFromResponse(response.status, await readJson(response), retryAfterOf(response));
      }
      try {
        const file = await readPdf(response);
        // A file that arrived as its caller aborted is not returned: the call ended with the signal.
        if (signal?.aborted) throw signal.reason;
        return file;
      } catch (error) {
        throw abortReason(signal) ?? (error instanceof ApiError ? error : new ApiError("unknown"));
      }
    },
  };
}

/** Every page of a cursor list, for option lists the UI needs whole (roles, branches). */
export async function collectPages<T>(
  load: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 50; guard++) {
    const page = await load(cursor);
    all.push(...page.items);
    if (!page.nextCursor) return all;
    cursor = page.nextCursor;
  }
  return all;
}

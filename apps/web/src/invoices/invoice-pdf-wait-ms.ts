import { ApiError } from "@/shared/api/api-error";

/** `pdf_busy` carries `Retry-After: 2`; a 429 names its own (ADR-0044 §4). */
const BUSY_WAIT_MS = 2_000;

/**
 * How long the button stays unavailable after the server asked for a wait, or null when it named
 * none the page can use. The server's figure is honoured as it is, whatever its length: a short one
 * is not stretched and a long one is not cut. Only `pdf_busy`, whose own wait is 2 s, is raised to
 * it. `Retry-After` is read from the typed error only, never from response details.
 */
export function waitMsFor(error: unknown, busy: boolean): number | null {
  const named = error instanceof ApiError ? error.retryAfterSeconds : undefined;
  const ms = Math.round((named ?? (busy ? BUSY_WAIT_MS / 1_000 : 0)) * 1_000);
  if (busy) return ms >= BUSY_WAIT_MS ? ms : BUSY_WAIT_MS;
  return ms > 0 ? ms : null;
}

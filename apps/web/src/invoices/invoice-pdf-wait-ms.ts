import { ApiError } from "@/shared/api/api-error";

/** `pdf_busy` carries `Retry-After: 2`; a 429 names its own (ADR-0044 §4). */
const BUSY_WAIT_MS = 2_000;
/** A named wait the page should not sit out: the user repeats the call by hand instead. */
const LONGEST_WAIT_MS = 60_000;

/**
 * How long to wait before the same call is made again, or null when the page should not wait: the
 * server named no time, named one too short to be useful, or one too long to sit through.
 * `Retry-After` is read from the typed error only, never from response details.
 */
export function waitMsFor(error: unknown, busy: boolean): number | null {
  const named = error instanceof ApiError ? error.retryAfterSeconds : undefined;
  const ms = Math.round((named ?? (busy ? BUSY_WAIT_MS / 1_000 : 0)) * 1_000);
  return ms >= BUSY_WAIT_MS && ms <= LONGEST_WAIT_MS ? ms : null;
}

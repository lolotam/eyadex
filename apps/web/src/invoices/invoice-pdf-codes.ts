/** The three calls of the invoice PDF flow (ADR-0044). */
export type Step = "request" | "status" | "open";

/** True when the caller may not go on: signed out, or no longer allowed to see this invoice. */
export function isRefusal(code: string): boolean {
  return REFUSALS.has(code);
}

const REFUSALS: ReadonlySet<string> = new Set([
  "unauthorized",
  "two_factor_required",
  "account_disabled",
  "subscription_blocked",
  "module_disabled",
  "forbidden",
  "not_found",
]);

/** True when the server names a wait: a limited caller, or a full queue. */
export function asksWait(code: string): boolean {
  return code === "rate_limited" || code === "pdf_busy";
}

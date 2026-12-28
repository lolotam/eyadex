import { FINANCE_F2_ERROR_CODES, type WebErrorCode } from "@eyadex/contracts/common";

export class ApiError extends Error {
  readonly code: WebErrorCode;
  readonly details: Readonly<Record<string, string | number>>;
  /**
   * How long the server asked to wait before the same call is made again: its `Retry-After`, in seconds.
   * It is the error's own typed metadata, never a value in `details`, and exists only on a refusal that
   * carries one (`rate_limited`, `pdf_busy`).
   *
   * Declared, not initialized: a field with an initializer would put an `undefined` on every error, and
   * an error without a wait keeps the shape it always had.
   */
  declare readonly retryAfterSeconds?: number;

  constructor(
    code: WebErrorCode,
    message?: string,
    details: Readonly<Record<string, string | number>> = {},
    retryAfterSeconds?: number,
  ) {
    super(message ?? code);
    this.code = code;
    this.details = details;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
    this.name = "ApiError";
  }
}

export function errorCodeOf(error: unknown): WebErrorCode {
  return error instanceof ApiError ? error.code : "unknown";
}

/**
 * The server has no WhatsApp configured (spec §7.1: both Evolution settings unset). `unavailable` is
 * not in the web error catalogue, so it arrives as `unknown` with the raw code in `details.code`.
 */
export function isWhatsappUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiError && error.code === "unknown" && error.details["code"] === "unavailable"
  );
}

export function whatsappUnavailableError(): ApiError {
  return new ApiError("unknown", undefined, { code: "unavailable" });
}

/**
 * The invoice PDF pipeline is off on the server (ADR-0044 §2): an authorized and well-formed call answers
 * 503 `unknown` whose one detail is the `pdf_unavailable` marker, and only that shape means "off". Any
 * other failure — a busy or failed render, a limiter that is down, a gateway's page — is not one.
 */
export function isPdfUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.code === "unknown" &&
    error.details["code"] === "pdf_unavailable"
  );
}

/** The refusal of an invoice PDF route while the pipeline is off; the mock raises it as the API does. */
export function pdfUnavailableError(): ApiError {
  return new ApiError("unknown", undefined, { code: "pdf_unavailable" });
}

/** The finance F2 refusal codes (spec §4.6); the web catalogue carries every one of them. */
export type FinanceF2Code = (typeof FINANCE_F2_ERROR_CODES)[number];

/**
 * A finance F2 refusal (spec §4.6). The web catalogue knows these codes and the web carries their
 * messages in `errors.*`, so the refusal is its own code — no `details.code` workaround.
 */
export function financeError(code: FinanceF2Code): ApiError {
  return new ApiError(code);
}

/** The i18n `errors.*` key of a failure: the catalogued code of the error. */
export function errorKeyOf(error: unknown): string {
  return errorCodeOf(error);
}

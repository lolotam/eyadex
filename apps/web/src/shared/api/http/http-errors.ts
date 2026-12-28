import { z } from "zod";
import { webErrorCodeSchema } from "@eyadex/contracts/common";
import { ApiError } from "../api-error";

// Loose on purpose: an unknown code must still be read so it can become "unknown".
const envelopeSchema = z.object({ code: z.string(), details: z.unknown().optional() });
const issueListSchema = z.array(
  z.object({ path: z.array(z.union([z.string(), z.number()])), code: z.string() }),
);

/**
 * The web `details` record. The API's validation list `[{ path, code }]` becomes `{ "a.b": code }`;
 * an object keeps its number and string values only (e.g. `count`), never nested lists such as
 * member names.
 */
export function flattenDetails(details: unknown): Record<string, string | number> {
  const issues = issueListSchema.safeParse(details);
  if (issues.success) {
    return Object.fromEntries(issues.data.map((issue) => [issue.path.join("."), issue.code]));
  }
  if (details === null || typeof details !== "object" || Array.isArray(details)) return {};
  const flat: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === "number" || typeof value === "string") flat[key] = value;
  }
  return flat;
}

/**
 * The error a failed response becomes: the envelope's code when the web knows it.
 *
 * The finance F2 codes are in the web catalogue, so a refusal arrives as its own code and the screen
 * reads `errors.<code>` — the same message it read before, when the code travelled in `details.code`.
 * A code the web does not catalogue yet (the F3 report codes, until their web slice ships their
 * translations) still falls back to `unknown` with the raw code readable under `details.code`.
 *
 * `retryAfterSeconds` is the response's `Retry-After`. It becomes the error's own metadata and never a
 * detail, and it is dropped with the details of the two invoice PDF refusals (ADR-0044 §9: the server
 * sends no retry header with them). A body that is not an API envelope is read as before, without it.
 */
export function errorFromResponse(
  status: number,
  body: unknown,
  retryAfterSeconds?: number,
): ApiError {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) {
    if (status === 401) return new ApiError("unauthorized");
    if (status === 409) return new ApiError("conflict");
    return new ApiError("unknown");
  }
  const code = webErrorCodeSchema.safeParse(envelope.data.code);
  if (code.success) {
    // The two invoice PDF refusals carry no detail a screen may read. The body's details are dropped
    // unread, so a supplied marker or key can reach neither a toast nor a log.
    if (code.data === "pdf_pending" || code.data === "pdf_request_required")
      return new ApiError(code.data);
    return new ApiError(
      code.data,
      undefined,
      flattenDetails(envelope.data.details),
      retryAfterSeconds,
    );
  }
  // A code the web does not catalogue (e.g. WhatsApp's `unavailable`, the F3 report codes) stays
  // readable under `details.code`.
  return new ApiError(
    "unknown",
    undefined,
    {
      ...flattenDetails(envelope.data.details),
      code: envelope.data.code,
    },
    retryAfterSeconds,
  );
}

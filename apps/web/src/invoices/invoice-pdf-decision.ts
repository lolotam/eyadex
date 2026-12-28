import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import { errorCodeOf, isPdfUnavailable } from "@/shared/api/api-error";
import { asksWait, isRefusal } from "./invoice-pdf-codes";
import { phaseOfAnswer, type PdfPhase } from "./invoice-pdf-phase";
import { waitMsFor } from "./invoice-pdf-wait-ms";

/**
 * What the page does after a failed call: one phase to show, and at most one thing more. The page
 * never repeats a call by itself (ADR-0044 §4: «429 pauses until `Retry-After`, then manual retry»):
 * `holdMs` only keeps the button unavailable for that long, and the user presses again after it.
 */
export type Decision = {
  phase: PdfPhase;
  /** How long the button stays unavailable before the manual retry; null when it may be pressed now. */
  holdMs: number | null;
};

/** The call a failed call was, so the decision can tell an open's 409 from a request's. */
type Step = "request" | "status" | "open";

/**
 * The one decision for a failed call. The first matching line wins, as the API's own guard order
 * does: a refusal that comes first says nothing about the file.
 */
export function decideFailure(error: unknown, step: Step): Decision {
  if (isPdfUnavailable(error)) return { phase: { name: "unavailable" }, holdMs: null };
  const code = errorCodeOf(error);
  // An open that finds no file answers with the status it would have read (ADR-0044 §1): the wait
  // for the file goes on, bounded as every wait is.
  if (step === "open" && code === "pdf_pending")
    return { phase: { name: "pending" }, holdMs: null };
  if (code === "pdf_request_required") return { phase: { name: "new_copy" }, holdMs: null };
  // The invoice changed under the call (412): the copy asked for is not the current one.
  if (code === "precondition_required" || code === "version_conflict") {
    return { phase: { name: "new_copy" }, holdMs: null };
  }
  // The server asked for a wait. After it the same call is made again by hand, never by the page:
  // a refused request started no work, so a status read would find nothing, and would ask for a new
  // copy instead. `held` keeps the button unavailable until the wait is over.
  if (asksWait(code)) {
    const holdMs = waitMsFor(error, code === "pdf_busy");
    return {
      phase: { name: "error", code, step, final: false, held: holdMs !== null },
      holdMs,
    };
  }
  // A refusal ends the flow. A fault of this call alone (network, 5xx) is repeated by hand.
  return {
    phase: { name: "error", code, step, final: isRefusal(code), held: false },
    holdMs: null,
  };
}

/** A request or a status read answers a status; an open answers the file. */
export function decideAnswer(status: InvoicePdfStatus["status"]): Decision {
  return { phase: phaseOfAnswer(status), holdMs: null };
}

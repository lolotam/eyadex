import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import { errorCodeOf, isPdfUnavailable } from "@/shared/api/api-error";
import { asksWait, isRefusal } from "./invoice-pdf-codes";
import { phaseOfAnswer, type PdfPhase } from "./invoice-pdf-phase";
import { waitMsFor } from "./invoice-pdf-wait-ms";

/** What the page does after a failed call: one phase, and at most one move. */
export type Decision = {
  phase: PdfPhase;
  /** Repeat the same call after this many ms (the same key for a request); null to only show. */
  againMs: number | null;
};

/** The call a failed call was, so the decision can tell an open's 409 from a request's. */
type Step = "request" | "status" | "open";

/**
 * The one decision for a failed call. The first matching line wins, as the API's own guard order
 * does: a refusal that comes first says nothing about the file.
 */
export function decideFailure(error: unknown, step: Step): Decision {
  if (isPdfUnavailable(error)) return { phase: { name: "unavailable" }, againMs: null };
  const code = errorCodeOf(error);
  // An open that finds no file answers with the status it would have read (ADR-0044 §1).
  if (step === "open" && code === "pdf_pending")
    return { phase: { name: "pending" }, againMs: null };
  if (code === "pdf_request_required") return { phase: { name: "new_copy" }, againMs: null };
  // The invoice changed under the call (412): the copy asked for is not the current one.
  if (code === "precondition_required" || code === "version_conflict") {
    return { phase: { name: "new_copy" }, againMs: null };
  }
  // The server asked for a wait. After it the same call is made again: a refused request started
  // no work, so a status read would find nothing, and would ask for a new copy instead.
  if (asksWait(code)) {
    const waitMs = waitMsFor(error, code === "pdf_busy");
    // With a usable wait the page repeats the call itself; without one the user does, by hand.
    return {
      phase: { name: "error", code, step, final: false, retrying: waitMs !== null },
      againMs: waitMs,
    };
  }
  // A refusal ends the flow. A fault of this call alone (network, 5xx) is repeated by hand.
  return {
    phase: { name: "error", code, step, final: isRefusal(code), retrying: false },
    againMs: null,
  };
}

/** A request or a status read answers a status; an open answers the file. */
export function decideAnswer(status: InvoicePdfStatus["status"]): Decision {
  return { phase: phaseOfAnswer(status), againMs: null };
}

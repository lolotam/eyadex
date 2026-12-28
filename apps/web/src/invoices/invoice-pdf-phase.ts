import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";

/**
 * What the PDF control shows for one invoice. The status words are the server's; the rest is what
 * the page does about them.
 */
export type PdfPhase =
  /** Nothing is asked yet: one click requests the current PDF. */
  | { name: "idle" }
  /** A call is in flight: the button is busy at once and cannot be pressed again. */
  | { name: "busy"; step: "request" | "status" | "open" }
  /** The server is preparing the file. Only the status is read again, on a timer. */
  | { name: "pending" }
  /** The file is ready. It opens by a fresh click, never from a status read. */
  | { name: "ready" }
  /** The wait stopped while the file was still being prepared. */
  | { name: "waiting"; why: WaitStop }
  /** No current file: the invoice is read again, then a new copy is requested. */
  | { name: "new_copy" }
  | { name: "failed" }
  | { name: "cancelled" }
  /** The feature is off on the server. */
  | { name: "unavailable" }
  /**
   * A refusal (`final`: the flow ends here), a fault to repeat by hand, or a call the server asked
   * to wait for (`held`: the button stays unavailable until that wait is over; nothing is repeated
   * by the page, the user presses again after it).
   */
  | {
      name: "error";
      code: string;
      step: "request" | "status" | "open";
      final: boolean;
      held: boolean;
    };

/** Why a wait stopped. From each, the only way on is one status read, by hand. */
export type WaitStop = "stopped" | "timeout" | "offline" | "hidden";

/** The phase a successful status answer leaves the flow in. */
export function phaseOfAnswer(status: InvoicePdfStatus["status"]): PdfPhase {
  switch (status) {
    case "pending":
      return { name: "pending" };
    case "ready":
      return { name: "ready" };
    case "request_required":
      return { name: "new_copy" };
    case "failed":
      return { name: "failed" };
    case "cancelled":
      return { name: "cancelled" };
  }
}

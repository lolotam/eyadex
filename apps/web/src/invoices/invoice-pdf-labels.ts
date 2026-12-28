import type { TranslationKey } from "@/shared/i18n/dictionary";
import type { PdfPhase, WaitStop } from "./invoice-pdf-phase";

/** The one button's sentence: what a press does now. */
export function labelOf(phase: PdfPhase): TranslationKey {
  switch (phase.name) {
    case "ready":
      return "finance.detail.pdfOpen";
    case "waiting":
      return "finance.detail.pdfCheckStatus";
    case "new_copy":
      return "finance.detail.pdfNewCopy";
    case "error":
      if (phase.final) return "finance.detail.pdfError";
      // A server-named wait: the sentence stays «إعادة المحاولة», and the button is unavailable
      // until the wait is over. The page never repeats the call by itself.
      return "finance.detail.pdfRetry";
    // idle, busy, pending, failed, cancelled, unavailable: the request is what the button offers.
    default:
      return "finance.detail.pdfPrepare";
  }
}

/** The sentence beside the button: why the page waits, or why it stopped. */
const WAIT_NOTE: Record<WaitStop, TranslationKey> = {
  stopped: "finance.detail.pdfStopped",
  timeout: "finance.detail.pdfStillPreparing",
  offline: "finance.detail.pdfOffline",
  hidden: "finance.detail.pdfHidden",
};

/** The sentence in the live region beside the button; null keeps the region empty. */
export function noteOf(phase: PdfPhase): TranslationKey | null {
  switch (phase.name) {
    case "busy":
      return "finance.detail.pdfPreparing";
    case "pending":
      return "finance.detail.pdfStillPreparing";
    case "waiting":
      return WAIT_NOTE[phase.why];
    // A file the server could not prepare, or stopped preparing: the button offers a new request.
    case "failed":
      return "finance.detail.pdfFailed";
    case "cancelled":
      return "finance.detail.pdfCancelled";
    default:
      return null;
  }
}

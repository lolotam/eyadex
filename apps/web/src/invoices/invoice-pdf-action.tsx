import { useEffect, useId, useRef } from "react";
import { FileDown, LoaderCircle } from "lucide-react";
import type { WebErrorCode } from "@eyadex/contracts/common";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/shared/i18n/i18n-provider";
import { labelOf, noteOf } from "./invoice-pdf-labels";
import { useInvoicePdf } from "./use-invoice-pdf";

type Props = {
  invoiceId: string;
  /** Every failure except the off marker, for the page's own localized error line. */
  onErrorChange: (code: WebErrorCode | null) => void;
};

/**
 * The invoice PDF control (ADR-0044): one button, an always-mounted live region, and a way to stop
 * waiting. A press requests the file; a ready file opens by a fresh press, inside the click.
 */
export function InvoicePdfAction({ invoiceId, onErrorChange }: Props) {
  const { t } = useI18n();
  const statusId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const pdf = useInvoicePdf(invoiceId);
  const { phase } = pdf;
  // #271: a natively disabled button cannot keep the focus, so the busy state is announced rather
  // than enforced by `disabled`; the hook refuses a press while a call is in flight.
  const busy = phase.name === "busy" || phase.name === "pending";
  const note = noteOf(phase);
  // The page shows every failure in its own localized line; the off marker is shown here instead.
  const reported: WebErrorCode | null =
    phase.name === "error" ? (phase.code as WebErrorCode) : null;
  // The return value of a callback is never React's: an arrow with a block body returns nothing,
  // so a caller whose callback returns a value (a state setter does) is not taken for a cleanup.
  useEffect(() => {
    onErrorChange(reported);
  }, [onErrorChange, reported]);
  // After a failure the focus returns to the button, which is where the next step now is (#271).
  const failed =
    phase.name === "error" ||
    phase.name === "unavailable" ||
    phase.name === "failed" ||
    phase.name === "cancelled";
  useEffect(() => {
    if (failed) button.current?.focus();
  }, [failed]);

  return (
    // One element in the page's action row, which spaces its items with a gap. Nothing here opens
    // room while there is nothing to show: the room of each part is its own padding, added only
    // while that part has text, so an idle control is exactly its button.
    <span className="inline-flex max-sm:w-full flex-wrap items-center">
      <Button
        ref={button}
        variant="outline"
        size="sm"
        // Below the sm breakpoint the one action takes the whole row (P5: full-width primary action).
        className="max-sm:min-h-11 max-sm:w-full"
        aria-disabled={busy || !pressable(phase)}
        aria-busy={busy}
        aria-describedby={note ? statusId : undefined}
        onClick={pdf.press}
      >
        {busy ? (
          <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
        ) : (
          <FileDown className="size-4" aria-hidden />
        )}
        {t(labelOf(phase))}
      </Button>
      {phase.name === "pending" && (
        <Button
          variant="ghost"
          size="sm"
          // Also full width on a phone: it sits under the primary action, not squeezed beside it.
          className="max-sm:min-h-11 max-sm:w-full ps-2"
          onClick={pdf.stop}
        >
          {t("finance.detail.pdfStopWaiting")}
        </Button>
      )}
      {phase.name === "unavailable" && (
        <span className="ps-2 text-sm text-muted-foreground">
          {t("finance.detail.pdfUnavailable")}
        </span>
      )}
      {/* Always mounted: a live region created together with its text is often not announced. */}
      <span
        id={statusId}
        role="status"
        aria-live="polite"
        className={
          // A flex item keeps its padding when empty, so the room is taken only while there is text.
          note ? "ps-2 text-sm text-muted-foreground" : "text-sm text-muted-foreground"
        }
      >
        {note ? t(note) : ""}
      </span>
    </span>
  );
}

/**
 * False while a press would do nothing. Kept in step with the hook's own `press`, which refuses the
 * same phases: a refusal, the rest of a server-named wait, and the off marker (nothing can be
 * prepared until the server switches the feature on).
 */
function pressable(phase: Parameters<typeof labelOf>[0]): boolean {
  if (phase.name === "unavailable") return false;
  return phase.name !== "error" || (!phase.final && !phase.held);
}

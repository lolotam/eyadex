import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import { useApi } from "@/shared/api/api-provider";
import { usePersona } from "@/shared/persona/persona-provider";
import { decideAnswer, decideFailure, type Decision } from "./invoice-pdf-decision";
import type { PdfPhase } from "./invoice-pdf-phase";
import { nextPollDelayMs, withinWaitLimit } from "./invoice-pdf-poll";
import { invoiceKeys } from "./invoice-queries";
import { closePdfTab, openPdfTab, showPdf } from "./invoice-pdf-tab";
import type { Wait } from "./invoice-pdf-wait";
import { usePdfScope, usePdfWait } from "./use-pdf-wait";

type Step = "request" | "status" | "open";

/** What one flow remembers between its calls. It lives in a ref: nothing is saved. */
type Memory = {
  /** The request's idempotency key. Kept until a request is answered, so a retry is one intent. */
  key: string;
  /** When the server first answered `pending`; the six-minute bound counts from here. */
  since: number | null;
  /** The tab opened inside the click, closed on every exit that does not show the file. */
  tab: Window | null;
  /** Counts every rest, so an answer of a call made before a rest is never shown after it. */
  ticket: number;
};

/** The three calls of the flow, each with its cancellation. */
function call(
  api: ReturnType<typeof useApi>,
  persona: ReturnType<typeof usePersona>["persona"],
  invoiceId: string,
  key: string,
  step: Step,
  signal: AbortSignal,
): Promise<InvoicePdfStatus | Blob> {
  if (step === "open") return api.finance.pdf(persona, invoiceId, signal);
  if (step === "status") return api.finance.invoicePdfStatus(persona, invoiceId, signal);
  return api.finance.requestInvoicePdf(persona, invoiceId, key, signal);
}

/** The call a server-named wait repeats: the one that was refused. */
function stepOf(phase: PdfPhase): Step {
  return phase.name === "error" ? phase.step : "status";
}

/**
 * The invoice PDF as the P5 handoff contract describes it (ADR-0044): one click requests the
 * current file, only the status is read on a timer, and a ready file opens by a fresh click.
 * Nothing is saved: a new invoice, caller, session or mount starts from nothing.
 */
export function useInvoicePdf(invoiceId: string) {
  const api = useApi();
  const { persona } = usePersona();
  const scope = usePdfScope(invoiceId);
  const { wait, owns } = usePdfWait(scope);
  const queryClient = useQueryClient();
  const memory = useRef<Memory>({ key: crypto.randomUUID(), since: null, tab: null, ticket: 0 });
  const [phase, setPhase] = useState<PdfPhase>({ name: "idle" });
  // The memory belongs to one scope: a new scope starts from nothing, before anything is shown.
  const memoryFor = useRef(scope);
  if (memoryFor.current !== scope) {
    memoryFor.current = scope;
    // The tab of the old scope is nobody's now; it must not stay open over the new one.
    closePdfTab(memory.current.tab);
    memory.current = { key: crypto.randomUUID(), since: null, tab: null, ticket: 0 };
  }
  const shownFor = useRef(scope);
  if (shownFor.current !== scope) {
    shownFor.current = scope;
    setPhase({ name: "idle" });
  }
  // Ends the wait and closes the tab when the page goes away. The latest memory is read here, so
  // an unmount after a scope change ends the right one.
  const latest = useRef(memory);
  latest.current = memory;
  useEffect(() => () => closePdfTab(latest.current.current.tab), []);

  /** True while a call may still change the page: its wait is ours and nothing rested since. */
  const live = (started: Wait, ticket: number) => owns(started) && memory.current.ticket === ticket;

  /** Ends the wait and shows a resting phase. Nothing polls after it. */
  const rest = (next: PdfPhase) => {
    wait.halt();
    memory.current.ticket += 1;
    setPhase(next);
  };

  /** One call. Its answer and its failure both reach `apply` once, and only while they are live. */
  const perform = async (step: Step, tab: Window | null = null): Promise<void> => {
    const started = wait;
    const ticket = memory.current.ticket;
    // The tab is this open's alone: a late answer can close it, and never a tab a later open made.
    const ownTab = () => {
      if (memory.current.tab === tab) memory.current.tab = null;
      closePdfTab(tab);
    };
    setPhase({ name: "busy", step });
    try {
      const answer = await call(api, persona, invoiceId, memory.current.key, step, started.call());
      // Not ours any more (stopped, scope changed, unmounted), or anything but the file: an open
      // that does not show the file leaves no empty tab behind.
      if (!live(started, ticket)) return ownTab();
      started.answered();
      if (answer instanceof Blob) {
        showPdf(tab, answer, `${invoiceId}.pdf`);
        memory.current.tab = null;
        return rest({ name: "ready" });
      }
      ownTab();
      apply(started, ticket, decideAnswer(answer.status));
    } catch (error) {
      ownTab();
      if (!live(started, ticket)) return;
      started.answered();
      apply(started, ticket, decideFailure(error, step));
    }
  };

  /** Shows a decision's phase, and makes its one move when it has one. */
  const apply = (started: Wait, ticket: number, decision: Decision) => {
    const next = decision.phase;
    // Only a file still being prepared is waited for; any other answer starts the clock afresh.
    memory.current.since = next.name === "pending" ? (memory.current.since ?? Date.now()) : null;
    if (next.name === "pending") {
      setPhase(next);
      return schedule(started, ticket);
    }
    if (decision.againMs === null) return rest(next);
    setPhase(next);
    started.after(decision.againMs, () => {
      if (live(started, ticket)) void perform(stepOf(next));
    });
  };

  /** Reads the status again after the poll interval; stops the wait when the page cannot. */
  const schedule = (started: Wait, ticket: number) => {
    if (document.hidden || !navigator.onLine) {
      return rest({ name: "waiting", why: document.hidden ? "hidden" : "offline" });
    }
    const waited = Date.now() - (memory.current.since ?? Date.now());
    if (!withinWaitLimit(waited)) return rest({ name: "waiting", why: "timeout" });
    started.after(nextPollDelayMs(waited), () => {
      // Checked here and now, not only when the interval was set: the page may have been hidden
      // or gone offline while the timer ran, and a hidden page reads nothing.
      if (!live(started, ticket)) return;
      if (document.hidden || !navigator.onLine) {
        return rest({ name: "waiting", why: document.hidden ? "hidden" : "offline" });
      }
      void perform("status");
    });
  };

  // A hidden page or a lost connection stops the wait at once (ADR-0044: pause when hidden or
  // offline), not at the next tick. The server's work goes on; the user checks the status by hand.
  useEffect(() => {
    const interrupt = () => {
      if (phase.name !== "pending") return;
      rest({ name: "waiting", why: document.hidden ? "hidden" : "offline" });
    };
    document.addEventListener("visibilitychange", interrupt);
    window.addEventListener("offline", interrupt);
    return () => {
      document.removeEventListener("visibilitychange", interrupt);
      window.removeEventListener("offline", interrupt);
    };
  });
  // The timer's own check covers a page already hidden when the interval was set; the listener
  // above covers one hidden while the timer runs. Both end in the same resting phase.

  /** Reads the invoice again, so the next request is for its current version (ADR-0044). */
  const refreshInvoice = () =>
    void queryClient.invalidateQueries({ queryKey: [...invoiceKeys.all, "detail", invoiceId] });

  return {
    phase,
    /** The button. A ready file opens its tab inside the click, before anything is awaited. */
    press: () => {
      if (phase.name === "busy" || phase.name === "pending") return;
      // Nothing to press while the page repeats a call by itself: a press would only duplicate it,
      // and after a refusal nothing about the file may be asked again from this page.
      if (
        phase.name === "unavailable" ||
        (phase.name === "error" && (phase.final || phase.retrying))
      )
        return;
      if (phase.name === "ready") {
        const tab = openPdfTab();
        memory.current.tab = tab;
        return void perform("open", tab);
      }
      if (phase.name === "waiting") return void perform("status");
      // A fault of one call is repeated as it was: the same call, and the same key for a request.
      if (phase.name === "error") {
        memory.current.since = null;
        return void perform(phase.step);
      }
      // idle, new_copy, failed, cancelled: a new intent, so a new key.
      if (phase.name === "new_copy") refreshInvoice();
      memory.current.key = crypto.randomUUID();
      memory.current.since = null;
      return void perform("request");
    },
    /** «إيقاف الانتظار»: the user stops waiting; the server's work is not cancelled. */
    stop: () => rest({ name: "waiting", why: "stopped" }),
  };
}

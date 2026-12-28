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
  /** A call is in flight. Set on the ref at once, so a second press in the same tick is refused. */
  busy: boolean;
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
  const memory = useRef<Memory>({
    key: crypto.randomUUID(),
    since: null,
    tab: null,
    ticket: 0,
    busy: false,
  });
  const [phase, setPhase] = useState<PdfPhase>({ name: "idle" });
  // The memory belongs to one scope: a new scope starts from nothing, before anything is shown.
  const memoryFor = useRef(scope);
  if (memoryFor.current !== scope) {
    memoryFor.current = scope;
    // The tab of the old scope is nobody's now; it must not stay open over the new one.
    closePdfTab(memory.current.tab);
    memory.current = {
      key: crypto.randomUUID(),
      since: null,
      tab: null,
      ticket: 0,
      busy: false,
    };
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
    memory.current.busy = false;
    setPhase(next);
  };

  /** One call. Its answer and its failure both reach `apply` once, and only while they are live. */
  const perform = async (step: Step, tab: Window | null = null): Promise<void> => {
    const started = wait;
    const mine = memory.current;
    const ticket = mine.ticket;
    // The tab is this open's alone: a late answer can close it, and never a tab a later open made.
    const ownTab = () => {
      if (mine.tab === tab) mine.tab = null;
      closePdfTab(tab);
    };
    // Set on the render's ref at once, not on the phase React renders later: two presses in one
    // tick make one call. Every exit below clears it, and only on the memory this call started
    // under: a scope change replaces that memory, and a call of the new scope owns its own flag.
    mine.busy = true;
    setPhase({ name: "busy", step });
    try {
      const answer = await call(api, persona, invoiceId, mine.key, step, started.call());
      // Not ours any more (stopped, scope changed, unmounted), or anything but the file: an open
      // that does not show the file leaves no empty tab behind.
      if (!live(started, ticket)) {
        ownTab();
        return;
      }
      started.answered();
      if (answer instanceof Blob) {
        showPdf(tab, answer, `${invoiceId}.pdf`);
        mine.tab = null;
        return rest({ name: "ready" });
      }
      ownTab();
      apply(started, ticket, decideAnswer(answer.status));
    } catch (error) {
      ownTab();
      if (!live(started, ticket)) return;
      started.answered();
      apply(started, ticket, decideFailure(error, step));
    } finally {
      mine.busy = false;
    }
  };

  /**
   * Shows a decision's phase. The page never repeats a call by itself: a server-named wait only
   * keeps the button unavailable (`held`) until it is over, and the next call is the user's press.
   */
  const apply = (started: Wait, ticket: number, decision: Decision) => {
    const next = decision.phase;
    // Only a file still being prepared is waited for; any other answer starts the clock afresh.
    memory.current.since = next.name === "pending" ? (memory.current.since ?? Date.now()) : null;
    if (next.name === "pending") {
      setPhase(next);
      return schedule(started, ticket);
    }
    rest(next);
    const { holdMs } = decision;
    if (holdMs === null) return;
    // No call is in flight any more: the timer below only lifts the hold, so it must not be able
    // to cancel a call the user starts meanwhile. `rest` already halted the wait's activity.
    started.after(holdMs, () => {
      setPhase((shown) =>
        shown.name === "error" && shown.held ? { ...shown, held: false } : shown,
      );
    });
  };

  /** Reads the status again after the poll interval; stops the wait when the page cannot. */
  const schedule = (started: Wait, ticket: number) => {
    if (document.hidden || !navigator.onLine) {
      return rest({ name: "waiting", why: document.hidden ? "hidden" : "offline" });
    }
    started.after(nextPollDelayMs(waitedMs()), () => {
      // Checked here and now, not only when the interval was set: the page may have been hidden or
      // gone offline, or the browser may have run this timer late. A hidden page reads nothing, and
      // no read ever starts past the six-minute bound, however long the pause was.
      if (!live(started, ticket)) return;
      if (document.hidden || !navigator.onLine) {
        return rest({ name: "waiting", why: document.hidden ? "hidden" : "offline" });
      }
      if (!withinWaitLimit(waitedMs())) return rest({ name: "waiting", why: "timeout" });
      void perform("status");
    });
  };

  /** How long the server has been preparing the file, pauses included: the bound is never extended. */
  const waitedMs = () => Date.now() - (memory.current.since ?? Date.now());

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

  /**
   * Reads the invoice again so the next request is for its current version (ADR-0044), and answers
   * whether that read succeeded and is still this page's. A failed read answers false, whether the
   * refetch throws or the detail query ends in an error, so nothing is sent on a stale invoice; so
   * does a page that moved on meanwhile (another invoice, caller or session).
   */
  const refreshInvoice = async (mine: Memory): Promise<boolean> => {
    const ticket = mine.ticket;
    const detailKey = [...invoiceKeys.all, "detail", invoiceId];
    try {
      await queryClient.invalidateQueries({ queryKey: detailKey, refetchType: "active" });
    } catch {
      return false;
    }
    const state = queryClient.getQueryState(detailKey);
    return (
      memory.current === mine &&
      mine.ticket === ticket &&
      state !== undefined &&
      !state.status.includes("error")
    );
  };

  return {
    phase,
    /** The button. A ready file opens its tab inside the click, before anything is awaited. */
    press: () => {
      // The single-flight guard reads the ref, not the rendered phase: two presses before React
      // renders the busy state make one call, never two.
      if (memory.current.busy || phase.name === "pending") return;
      // Nothing to press after a refusal or the off marker, or until a server-named wait is over.
      if (phase.name === "unavailable" || (phase.name === "error" && (phase.final || phase.held)))
        return;
      if (phase.name === "ready") {
        const tab = openPdfTab();
        memory.current.tab = tab;
        return void perform("open", tab);
      }
      if (phase.name === "waiting") return void perform("status");
      // A fault of one call is repeated as it was: the same call, and the same key for a request. An
      // open is always a click, so its tab opens here again, before anything is awaited (lesson 6.1).
      if (phase.name === "error") {
        memory.current.since = null;
        if (phase.step === "open") {
          const tab = openPdfTab();
          memory.current.tab = tab;
          return void perform("open", tab);
        }
        return void perform(phase.step);
      }
      if (phase.name !== "new_copy") {
        // idle, failed, cancelled: a new intent, so a new key.
        memory.current.key = crypto.randomUUID();
        memory.current.since = null;
        return void perform("request");
      }
      // `new_copy`: the invoice is read again first, and the request waits for that read. Nothing
      // is sent when the read fails or the page moved on meanwhile: the button stays as it is.
      const mine = memory.current;
      const ticket = mine.ticket;
      mine.busy = true;
      setPhase({ name: "busy", step: "request" });
      void (async () => {
        let fresh = false;
        try {
          fresh = await refreshInvoice(mine);
        } finally {
          mine.busy = false;
        }
        // Only the same page, with nothing rested meanwhile, may show or send what this read was for.
        if (memory.current !== mine || mine.ticket !== ticket) return;
        if (!fresh) return rest({ name: "new_copy" });
        mine.key = crypto.randomUUID();
        mine.since = null;
        await perform("request");
      })();
    },
    /** «إيقاف الانتظار»: the user stops waiting; the server's work is not cancelled. */
    stop: () => rest({ name: "waiting", why: "stopped" }),
  };
}

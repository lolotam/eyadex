import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import { ApiError } from "@/shared/api/api-error";
import {
  AR,
  deferred,
  financeOf,
  pdfTest,
  renderPdf,
  statusRegion,
} from "./invoice-pdf-action.test-kit";

vi.mock("@/shared/api/api-provider", () => ({ useApi: () => ({ finance: pdfTest.finance }) }));
vi.mock("@/shared/persona/persona-provider", () => ({
  usePersona: () => ({ persona: pdfTest.persona }),
  useSession: () => ({ isLoading: false, session: { membershipId: pdfTest.membershipId } }),
}));

const INVOICE = "00000000-0000-7000-8000-000000000001";

/** A request whose answer (or failure) the test releases by hand, with its captured signal. */
function heldRequest() {
  const gate = deferred<InvoicePdfStatus>();
  const signals: AbortSignal[] = [];
  const requestPdf = vi.fn(
    (_p: unknown, _id: string, _key: string, signal?: AbortSignal): Promise<InvoicePdfStatus> => {
      if (signal) signals.push(signal);
      return gate.promise;
    },
  );
  pdfTest.finance = financeOf({ requestInvoicePdf: requestPdf });
  return { gate, signals, requestPdf };
}

function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("identity, staleness and refusals of the invoice PDF flow", () => {
  it("a caller or session change ends the flow: the call is aborted and its late answer discarded", async () => {
    const { gate, signals, requestPdf } = heldRequest();
    const view = renderPdf({ invoiceId: INVOICE });
    press(AR.prepare);
    await waitFor(() => expect(requestPdf).toHaveBeenCalledTimes(1));
    // Another member asks about the same invoice on the same page: the old wait is not theirs.
    pdfTest.persona = { kind: "clinic_admin", clinicId: "c", memberId: "member-2" };
    view.rerenderRender();
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.getByRole("button", { name: AR.prepare })).toBeTruthy();
    expect(statusRegion()).toHaveTextContent("");
    // Neither the old answer nor its failure may change the new caller's page.
    await act(async () => gate.resolve({ status: "pending" }));
    await act(async () => undefined);
    expect(statusRegion()).toHaveTextContent("");
    expect(screen.queryByRole("button", { name: AR.stopWaiting })).toBeNull();
    expect(pdfTest.lastError).toBeNull();
    // A changed resolved membership ends the wait the same way (#193).
    const second = heldRequest();
    // The hook reads the finance part on render: show it the new one before pressing again.
    view.rerenderRender();
    press(AR.prepare);
    await waitFor(() => expect(second.requestPdf).toHaveBeenCalledTimes(1));
    pdfTest.membershipId = "membership-2";
    view.rerenderRender();
    expect(second.signals[0]?.aborted).toBe(true);
  });

  it("a refusal ends the flow: the page shows its line and the control refuses presses", async () => {
    pdfTest.finance = financeOf({
      requestInvoicePdf: vi.fn(() => Promise.reject(new ApiError("forbidden"))),
    });
    renderPdf({ invoiceId: INVOICE });
    press(AR.prepare);
    await screen.findByRole("status");
    await waitFor(() => expect(pdfTest.lastError).toBe("forbidden"));
    const refused = screen.getByRole("button", { name: AR.errorLine });
    expect(refused).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(refused);
    expect(pdfTest.finance.requestInvoicePdf).toHaveBeenCalledTimes(1);
  });

  it("pauses when the page is hidden or offline, and only a manual check reads again", async () => {
    let reads = 0;
    const statusPdf = vi.fn((): Promise<InvoicePdfStatus> => {
      reads += 1;
      return Promise.resolve({ status: reads === 1 ? "pending" : "ready" });
    });
    pdfTest.finance = financeOf({
      requestInvoicePdf: vi.fn(() => Promise.resolve({ status: "pending" as const })),
      invoicePdfStatus: statusPdf,
    });
    renderPdf({ invoiceId: INVOICE });
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    // The interrupt effect of the pending phase must be committed before anything is dispatched.
    await act(async () => undefined);
    // Hidden while waiting: the wait stops at once, not at the next tick.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(await screen.findByRole("status")).toHaveTextContent(AR.hidden);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(statusPdf).not.toHaveBeenCalled();
    // A hidden page that comes back reads nothing on its own; the wait is over either way.
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    press(AR.checkStatus);
    await screen.findByRole("button", { name: AR.stopWaiting });
    await act(async () => undefined);
    // Offline now: the same pause, and the sentence names the connection, not the file.
    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    act(() => window.dispatchEvent(new Event("offline")));
    expect(await screen.findByRole("status")).toHaveTextContent(AR.offline);
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    // The browser also raises `online` on reconnect; TanStack Query's manager waits for it.
    act(() => window.dispatchEvent(new Event("online")));
    press(AR.checkStatus);
    await screen.findByRole("button", { name: AR.open });
  });

  it("new_copy: awaits the invoice refresh before the new request", async () => {
    // The refresh's read never settles on its own: the test releases it when the wait is proven.
    const refresh = deferred<{ id: string; version: number }>();
    let invoices = 0;
    let requests = 0;
    pdfTest.finance = financeOf({
      requestInvoicePdf: vi.fn((): Promise<InvoicePdfStatus> => {
        requests += 1;
        // The first press's request answers with no current file; the new copy's POST waits below.
        return requests === 1
          ? Promise.resolve({ status: "request_required" })
          : Promise.resolve({ status: "pending" });
      }),
      getInvoice: vi.fn(() => {
        invoices += 1;
        // The first read is the page's own; the refresh's read is the one that must be awaited.
        // The stub carries only what the flow reads; the shape cast keeps the probe's types quiet.
        return (
          invoices === 1 ? Promise.resolve({ id: INVOICE, version: 1 }) : refresh.promise
        ) as Promise<never>;
      }),
    });
    renderPdf({ invoiceId: INVOICE, watchDetail: true });
    // The initial read settles first: only the second call is the refresh's.
    await waitFor(() => expect(pdfTest.finance.getInvoice).toHaveBeenCalledTimes(1));
    press(AR.prepare);
    await waitFor(() => expect(screen.getByRole("button", { name: AR.newCopy })).toBeTruthy());
    press(AR.newCopy);
    await waitFor(() => expect(pdfTest.finance.getInvoice).toHaveBeenCalledTimes(2));
    // The refresh is still running: nothing may be sent yet, on a timer or otherwise.
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(requests).toBe(1);
    // The read settles: only now the new request goes out, for the current invoice.
    await act(async () => refresh.resolve({ id: INVOICE, version: 2 }));
    await waitFor(() => expect(requests).toBe(2));
  });
});

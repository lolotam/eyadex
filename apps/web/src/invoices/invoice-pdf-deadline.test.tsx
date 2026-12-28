import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import {
  AR,
  fakeTab,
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

const blob = new Blob(["%PDF-synthetic"], { type: "application/pdf" });

/**
 * A status read the network keeps hung: it records an abort and, like the mock's own `pause`, it
 * ends with the abort's reason. Whatever the test releases later stands for the server's answer.
 */
function hungStatusRead() {
  const aborted = vi.fn();
  let release: ((status: InvoicePdfStatus["status"]) => void) | null = null;
  const statusPdf = vi.fn(
    (_p: unknown, _id: string, signal?: AbortSignal): Promise<InvoicePdfStatus> => {
      signal?.addEventListener("abort", () => aborted(), { once: true });
      return new Promise<InvoicePdfStatus>((resolve) => {
        release = (status) => resolve({ status });
      });
    },
  );
  return {
    statusPdf,
    aborted,
    /** Answers the hung read, unless an abort already ended it. */
    answer: (status: InvoicePdfStatus["status"]) => release?.(status),
  };
}

function pendingRequest(): Partial<typeof pdfTest.finance> {
  return {
    requestInvoicePdf: vi.fn(() => Promise.resolve({ status: "pending" as const })),
  };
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

describe("the invoice PDF wait's fixed wall deadline", () => {
  it("keeps a hung status read stoppable: «إيقاف الانتظار» works while the call is in flight", async () => {
    const { statusPdf, aborted } = hungStatusRead();
    pdfTest.finance = financeOf({ ...pendingRequest(), invoicePdfStatus: statusPdf });
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(statusPdf).toHaveBeenCalledTimes(1);
    // The call is in flight, so the stop stays on the page and pressing it ends the wait.
    expect(screen.getByRole("button", { name: AR.stopWaiting })).toBeTruthy();
    press(AR.stopWaiting);
    expect(aborted).toHaveBeenCalled();
    expect(statusRegion()).toHaveTextContent(AR.stopped);
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    // Stopped means stopped: no read starts on its own afterwards.
    const reads = statusPdf.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(statusPdf.mock.calls.length).toBe(reads);
  });

  it("aborts a still-hung status read at the six-minute bound, then offers only the manual check", async () => {
    const { statusPdf, aborted, answer } = hungStatusRead();
    const openPdf = vi.fn(() => Promise.resolve(blob));
    pdfTest.finance = financeOf({ ...pendingRequest(), invoicePdfStatus: statusPdf, pdf: openPdf });
    const windowTab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(windowTab);
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(statusPdf).toHaveBeenCalledTimes(1);
    // The bound is wall-clock from the first pending, the hung call included: 360 s, not a pause.
    await act(async () => vi.advanceTimersByTimeAsync(365_000));
    expect(aborted).toHaveBeenCalled();
    expect(statusRegion()).toHaveTextContent(AR.stillPreparing);
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    // Past the bound nothing reads on its own, and the ended call's answer is nobody's.
    const reads = statusPdf.mock.calls.length;
    answer("ready");
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(statusPdf.mock.calls.length).toBe(reads);
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    expect(openPdf).not.toHaveBeenCalled();
  });

  it("does not move the bound for a failed poll and its manual retry", async () => {
    let failNext = false;
    const statusPdf = vi.fn((): Promise<InvoicePdfStatus> => {
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("synthetic network failure"));
      }
      return Promise.resolve({ status: "pending" });
    });
    pdfTest.finance = financeOf({ ...pendingRequest(), invoicePdfStatus: statusPdf });
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    // Polls run `pending` to about 355 s of the wait; the next one fails on the network.
    await act(async () => vi.advanceTimersByTimeAsync(350_000));
    failNext = true;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    press(AR.retry);
    await screen.findByRole("button", { name: AR.stopWaiting });
    // The retried wait still ends at the original bound, so the manual check is all that is left.
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    const reads = statusPdf.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(statusPdf.mock.calls.length).toBe(reads);
  });

  it("a hidden page interrupts a hung status read, and its late ready is nobody's", async () => {
    const { statusPdf, answer } = hungStatusRead();
    const openPdf = vi.fn(() => Promise.resolve(blob));
    pdfTest.finance = financeOf({ ...pendingRequest(), invoicePdfStatus: statusPdf, pdf: openPdf });
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(statusPdf).toHaveBeenCalledTimes(1);
    // The page hides while the read hangs: the wait stops at once, in flight or not.
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(statusRegion()).toHaveTextContent(AR.hidden);
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    // Whatever the given-up read answers later must not reach the page.
    answer("ready");
    await act(async () => {});
    expect(statusRegion()).toHaveTextContent(AR.hidden);
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    expect(openPdf).not.toHaveBeenCalled();
    hidden.mockRestore();
  });
});

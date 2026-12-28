import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InvoicePdfStatus } from "@eyadex/contracts/finance-invoice-pdf";
import { ApiError } from "@/shared/api/api-error";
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

/** A finance whose request answers `first` and whose later status reads come from `polls`. */
function polling(first: InvoicePdfStatus["status"], polls: InvoicePdfStatus["status"][]) {
  const queue = [...polls];
  const requestPdf = vi.fn(() => Promise.resolve({ status: first }));
  const statusPdf = vi.fn(() => {
    const next = queue.shift();
    if (next === undefined) throw new Error("synthetic poll queue exhausted");
    return Promise.resolve({ status: next });
  });
  const openPdf = vi.fn(() => Promise.resolve(blob));
  pdfTest.finance = financeOf({
    requestInvoicePdf: requestPdf,
    invoicePdfStatus: statusPdf,
    pdf: openPdf,
  });
  return { requestPdf, statusPdf, openPdf };
}

function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic-pdf");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the invoice PDF flow on the control", () => {
  it("retries a faulted request with the same key and starts a new intent after `failed`", async () => {
    const keys: string[] = [];
    const requestPdf = vi.fn((_p: unknown, _id: string, key: string): Promise<InvoicePdfStatus> => {
      keys.push(key);
      return keys.length === 1
        ? Promise.reject(new Error("synthetic network failure"))
        : Promise.resolve({ status: "pending" });
    });
    const statusPdf = vi
      .fn<() => Promise<InvoicePdfStatus>>()
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "failed" });
    pdfTest.finance = financeOf({ requestInvoicePdf: requestPdf, invoicePdfStatus: statusPdf });
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.retry });
    // The fault is this call's alone: the same press repeats it, with the key it started with.
    press(AR.retry);
    await waitFor(() => expect(requestPdf).toHaveBeenCalledTimes(2));
    expect(keys[0]).toBe(keys[1]);
    // Two seconds later the status is read (`pending` again), then the next read says `failed`.
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(statusRegion()).toHaveTextContent(AR.stillPreparing));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(statusRegion()).toHaveTextContent(AR.failed));
    press(AR.prepare);
    await waitFor(() => expect(requestPdf).toHaveBeenCalledTimes(3));
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("stops the wait at six minutes and reads the status only by hand", async () => {
    const { requestPdf, statusPdf, openPdf } = polling("pending", []);
    // Pending until the bound has passed; only the manual check afterwards finds the file ready.
    let passed = false;
    statusPdf.mockImplementation(() => Promise.resolve({ status: passed ? "ready" : "pending" }));
    const windowTab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(windowTab);
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    // The six-minute bound: no request again, no open, ever; the polls run, then stop.
    await act(async () => vi.advanceTimersByTimeAsync(400_000));
    passed = true;
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    expect(statusRegion()).toHaveTextContent(AR.stillPreparing);
    expect(requestPdf).toHaveBeenCalledTimes(1);
    expect(openPdf).not.toHaveBeenCalled();
    const reads = statusPdf.mock.calls.length;
    expect(reads).toBeGreaterThan(10);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(statusPdf.mock.calls.length).toBe(reads);
    // The only way on is one manual status read, then the fresh open click.
    press(AR.checkStatus);
    await screen.findByRole("button", { name: AR.open });
    press(AR.open);
    await waitFor(() => expect(windowTab.location.href).toBe("blob:synthetic-pdf"));
  });

  it("«إيقاف الانتظار» stops the polls without cancelling the work, then a manual check", async () => {
    const { requestPdf, statusPdf, openPdf } = polling("pending", ["ready"]);
    const windowTab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(windowTab);
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("button", { name: AR.stopWaiting });
    press(AR.stopWaiting);
    expect(await screen.findByRole("status")).toHaveTextContent(AR.stopped);
    expect(screen.getByRole("button", { name: AR.checkStatus })).toBeTruthy();
    expect(requestPdf).toHaveBeenCalledTimes(1);
    expect(statusPdf).not.toHaveBeenCalled();
    expect(openPdf).not.toHaveBeenCalled();
    // No poll timer is left behind: the page does not read on its own after the stop.
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(statusPdf).not.toHaveBeenCalled();
    press(AR.checkStatus);
    await screen.findByRole("button", { name: AR.open });
    press(AR.open);
    await waitFor(() => expect(windowTab.location.href).toBe("blob:synthetic-pdf"));
  });

  // Spec (P5 handoff, plan line 130): 429 pauses until `Retry-After`, then the USER repeats the
  // call; no automatic POST. The candidate failure documents the automatic retry the code does now.
  it("429: waits out `Retry-After` and retries only by hand, with the same key", async () => {
    const keys: string[] = [];
    const requestPdf = vi.fn((_p: unknown, _id: string, key: string): Promise<InvoicePdfStatus> => {
      keys.push(key);
      return keys.length === 1
        ? Promise.reject(new ApiError("rate_limited", undefined, {}, 5))
        : Promise.resolve({ status: "pending" });
    });
    pdfTest.finance = financeOf({ requestInvoicePdf: requestPdf });
    renderPdf();
    press(AR.prepare);
    await screen.findByRole("status");
    await waitFor(() => expect(requestPdf).toHaveBeenCalledTimes(1));
    // Out the named five seconds: nothing may be sent again on its own.
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(requestPdf).toHaveBeenCalledTimes(1);
    // The press is the user's: the same call, with the same one intent.
    const prepare = screen.getByRole("button", { name: AR.prepare });
    expect(prepare).toHaveAttribute("aria-disabled", "false");
    press(AR.prepare);
    await waitFor(() => expect(requestPdf).toHaveBeenCalledTimes(2));
    expect(keys[1]).toBe(keys[0]);
  });

  // Spec: `pdf_busy` waits its two seconds, then the user repeats the open; no automatic open.
  it("pdf_busy on open: waits two seconds and opens only by hand again", async () => {
    const openPdf = vi
      .fn<() => Promise<Blob>>()
      .mockRejectedValueOnce(new ApiError("pdf_busy", undefined, {}, 2))
      .mockResolvedValueOnce(blob);
    pdfTest.finance = financeOf({
      requestInvoicePdf: vi.fn(() => Promise.resolve({ status: "ready" as const })),
      pdf: openPdf,
    });
    const windowTab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(windowTab);
    renderPdf();
    press(AR.prepare);
    const open = await screen.findByRole("button", { name: AR.open });
    fireEvent.click(open);
    await waitFor(() => expect(openPdf).toHaveBeenCalledTimes(1));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(openPdf).toHaveBeenCalledTimes(1);
    expect(window.open).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: AR.open }));
    await waitFor(() => expect(openPdf).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(windowTab.location.href).toBe("blob:synthetic-pdf"));
  });
});

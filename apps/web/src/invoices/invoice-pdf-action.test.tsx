import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, pdfUnavailableError } from "@/shared/api/api-error";
import { useI18n } from "@/shared/i18n/i18n-provider";
import {
  AR,
  deferred,
  fakeTab,
  financeOf,
  pdfTest,
  renderPdf,
  statusRegion,
} from "./invoice-pdf-action.test-kit";

// The ApiClient is the network boundary; the tab helpers stay real (their own test file covers them).
vi.mock("@/shared/api/api-provider", () => ({ useApi: () => ({ finance: pdfTest.finance }) }));
vi.mock("@/shared/persona/persona-provider", () => ({
  usePersona: () => ({ persona: pdfTest.persona }),
  useSession: () => ({ isLoading: false, session: { membershipId: pdfTest.membershipId } }),
}));

const blob = new Blob(["%PDF-synthetic"], { type: "application/pdf" });

const EN = {
  prepare: "Prepare PDF",
  open: "Open PDF",
  stopWaiting: "Stop waiting",
  busyNote: "Preparing PDF…",
  stillPreparing: "Still preparing the PDF…",
  retry: "Retry opening PDF",
  errorLine: "The PDF could not be opened",
  pdf_render_failed: "The PDF could not be generated; try again.",
};

/** The page's own localized error line, driven by the control's `onErrorChange`. */
function Feedback() {
  const [error, setError] = useState<string | null>(null);
  const { tDynamic, setLang } = useI18n();
  useEffect(() => {
    pdfTest.report = setError;
    return () => {
      pdfTest.report = null;
    };
  }, []);
  return (
    <>
      {error && <p role="alert">{tDynamic(`errors.${error}`)}</p>}
      <button onClick={() => setLang("en")}>English</button>
    </>
  );
}

function show(lang: "ar" | "en" = "ar") {
  return renderPdf({ lang, children: <Feedback /> });
}

/** A finance whose request answers `answer` at once: reused work, so no poll timer is needed. */
function answeredAtOnce(answer: { status: "pending" | "ready" }) {
  const request = vi.fn(() => Promise.resolve(answer));
  const file = deferred<Blob>();
  const openPdf = vi.fn(() => file.promise);
  pdfTest.finance = financeOf({ requestInvoicePdf: request, pdf: openPdf });
  return { request, file, openPdf };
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

describe("invoice PDF control, as the request flow", () => {
  it.each(["ar", "en"] as const)(
    "announces busy then pending, shows the stop control and refuses repeat presses in %s",
    async (lang) => {
      const gate = deferred<{ status: "pending" }>();
      const requestPdf = vi.fn(() => gate.promise);
      pdfTest.finance = financeOf({ requestInvoicePdf: requestPdf });
      show(lang);
      const prepare = await screen.findByRole("button", {
        name: lang === "ar" ? AR.prepare : EN.prepare,
      });
      const status = statusRegion();
      expect(status).toHaveTextContent("");
      expect(status).toHaveAttribute("aria-live", "polite");
      expect(prepare).not.toHaveAttribute("disabled");
      // One press: the second is refused while the call is in flight (#271: announced, not disabled).
      fireEvent.click(prepare);
      fireEvent.click(prepare);
      expect(await screen.findByRole("status")).toHaveTextContent(
        lang === "ar" ? AR.preparing : EN.busyNote,
      );
      expect(statusRegion()).toBe(status);
      expect(prepare).toHaveAttribute("aria-busy", "true");
      expect(prepare).toHaveAttribute("aria-disabled", "true");
      expect(prepare).not.toHaveAttribute("disabled");
      expect(prepare).toHaveAttribute("aria-describedby", status.id);
      expect(status.className).toBe("ps-2 text-sm text-muted-foreground");
      expect(requestPdf).toHaveBeenCalledTimes(1);
      await act(async () => gate.resolve({ status: "pending" }));
      // The answer arrives: pending shows its note and the stop control, and a press is still refused.
      await waitFor(() =>
        expect(statusRegion()).toHaveTextContent(
          lang === "ar" ? AR.stillPreparing : EN.stillPreparing,
        ),
      );
      expect(
        screen.getByRole("button", { name: lang === "ar" ? AR.stopWaiting : EN.stopWaiting }),
      ).toBeTruthy();
      fireEvent.click(prepare);
      expect(requestPdf).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["ar", "en"] as const)(
    "opens a ready file inside the click, points the tab at it and revokes the URL in %s",
    async (lang) => {
      const { file } = answeredAtOnce({ status: "ready" });
      const windowTab = fakeTab();
      const opened = vi.spyOn(window, "open").mockReturnValue(windowTab);
      show(lang);
      fireEvent.click(
        await screen.findByRole("button", { name: lang === "ar" ? AR.prepare : EN.prepare }),
      );
      // A ready answer needs no poll: the next press is the open.
      const open = await screen.findByRole("button", { name: lang === "ar" ? AR.open : EN.open });
      fireEvent.click(open);
      // The tab exists inside the click, before the download resolves.
      expect(opened).toHaveBeenCalledTimes(1);
      await act(async () => file.resolve(blob));
      await waitFor(() => expect(windowTab.location.href).toBe("blob:synthetic-pdf"));
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:synthetic-pdf");
      expect(screen.getByRole("button", { name: lang === "ar" ? AR.open : EN.open })).toBeTruthy();
      expect(statusRegion()).toHaveTextContent("");
    },
  );

  it("closes the failed open's tab, returns the focus, and the retry opens a fresh tab", async () => {
    const file = deferred<Blob>();
    const second = deferred<Blob>();
    const openPdf = vi.fn().mockReturnValueOnce(file.promise).mockReturnValueOnce(second.promise);
    pdfTest.finance = financeOf({
      requestInvoicePdf: vi.fn(() => Promise.resolve({ status: "ready" as const })),
      pdf: openPdf,
    });
    // A failed tab is closed for good: the retry press opens its own tab inside the click.
    const tabs: Array<ReturnType<typeof fakeTab>> = [];
    vi.spyOn(window, "open").mockImplementation(() => {
      const next = fakeTab();
      tabs.push(next);
      return next;
    });
    show();
    fireEvent.click(await screen.findByRole("button", { name: AR.prepare }));
    fireEvent.click(await screen.findByRole("button", { name: AR.open }));
    await act(async () => file.reject(new ApiError("pdf_render_failed")));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "تعذّر إنشاء ملف PDF؛ حاول مرة تانية.",
    );
    expect(tabs[0]?.close).toHaveBeenCalledTimes(1);
    expect(tabs[0]?.location.href).toBe("");
    // #271: after a failure the focus is back on the button, which is where the next step is.
    expect(screen.getByRole("button", { name: AR.retry })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: AR.retry }));
    fireEvent.click(screen.getByRole("button", { name: "English" }));
    expect(screen.getByRole("alert")).toHaveTextContent(EN.pdf_render_failed);
    // The retry press opens the tab inside the click again, and the file lands in that new tab.
    fireEvent.click(screen.getByRole("button", { name: EN.retry }));
    await act(async () => second.resolve(blob));
    await waitFor(() => expect(tabs[1]?.location.href).toBe("blob:synthetic-pdf"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: EN.open })).toBeTruthy();
    expect(tabs).toHaveLength(2);
    expect(tabs[1]?.close).not.toHaveBeenCalled();
  });

  it("falls back to a download link when the browser blocks the popup", async () => {
    const { file } = answeredAtOnce({ status: "ready" });
    vi.spyOn(window, "open").mockReturnValue(null);
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    show();
    fireEvent.click(await screen.findByRole("button", { name: AR.prepare }));
    fireEvent.click(await screen.findByRole("button", { name: AR.open }));
    await act(async () => file.resolve(blob));
    // No tab: the shared helper hands the file to a download link instead, and the flow still rests.
    await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: AR.open })).toBeTruthy();
    expect(statusRegion()).toHaveTextContent("");
  });

  it("closes the pending tab on unmount and discards the later file", async () => {
    const { openPdf, file } = answeredAtOnce({ status: "ready" });
    const windowTab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(windowTab);
    const view = show();
    fireEvent.click(await screen.findByRole("button", { name: AR.prepare }));
    fireEvent.click(await screen.findByRole("button", { name: AR.open }));
    await waitFor(() => expect(openPdf).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(windowTab.close).toHaveBeenCalledTimes(1);
    await act(async () => file.resolve(blob));
    expect(windowTab.location.href).toBe("");
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("shows the off marker in place and refuses presses until the server switches on", async () => {
    const requestPdf = vi.fn(() => Promise.reject(pdfUnavailableError()));
    pdfTest.finance = financeOf({ requestInvoicePdf: requestPdf });
    show();
    const prepare = await screen.findByRole("button", { name: AR.prepare });
    fireEvent.click(prepare);
    // The marker is its own sentence beside the button; the live region stays empty.
    expect(await screen.findByText(AR.unavailable)).toBeTruthy();
    expect(statusRegion()).toHaveTextContent("");
    // The off marker is the control's own note: the page shows no error line for it.
    expect(pdfTest.lastError).toBeNull();
    expect(prepare).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(prepare);
    expect(requestPdf).toHaveBeenCalledTimes(1);
  });
});

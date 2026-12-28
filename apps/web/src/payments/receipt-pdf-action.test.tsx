import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLayoutEffect } from "react";
import { ApiError } from "@/shared/api/api-error";
import { I18nProvider } from "@/shared/i18n/i18n-provider";
import { ReceiptPdfAction } from "./receipt-pdf-action";

const h = vi.hoisted(() => ({
  pdf: vi.fn(),
  persona: { kind: "custom", clinicId: "clinic", memberId: "one" },
}));
vi.mock("@/shared/api/api-provider", () => ({ useApi: () => ({ payments: { pdf: h.pdf } }) }));
vi.mock("@/shared/persona/persona-provider", () => ({
  usePersona: () => ({ persona: h.persona }),
}));

// The tab helpers stay real: only the browser globals they touch are stubbed, so `openPdfTab`,
// `showPdf` and `closePdfTab` run their own branch logic (`tab.closed`, the anchor fallback, the
// object-URL revoke timer).
const OBJECT_URL = "blob:receipt";
type StubTab = Window & {
  closed: boolean;
  location: { href: string };
  close: ReturnType<typeof vi.fn>;
};
const tabs: StubTab[] = [];
const open = vi.fn((): StubTab | null => {
  const created = {
    closed: false,
    location: { href: "" },
    close: vi.fn(() => {
      created.closed = true;
    }),
  } as unknown as StubTab;
  tabs.push(created);
  return created;
});
const createObjectURL = vi.fn(() => OBJECT_URL);
const revokeObjectURL = vi.fn();
const anchorClick = vi.fn(function (this: HTMLAnchorElement) {});
const original = {
  open: window.open,
  createObjectURL: (URL as { createObjectURL?: unknown }).createObjectURL,
  revokeObjectURL: (URL as { revokeObjectURL?: unknown }).revokeObjectURL,
  anchorClick: HTMLAnchorElement.prototype.click,
};
const define = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { configurable: true, writable: true, value });

const file = new Blob(["%PDF"], { type: "application/pdf" });
const view = (id = "receipt-a") => (
  <I18nProvider manageDocument={false}>
    <ReceiptPdfAction paymentId={id} />
  </I18nProvider>
);
function deferred() {
  let resolve!: (file: Blob) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Blob>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
beforeEach(() => {
  vi.clearAllMocks();
  tabs.length = 0;
  h.persona = { kind: "custom", clinicId: "clinic", memberId: "one" };
  h.pdf.mockResolvedValue(file);
  window.open = open as unknown as typeof window.open;
  define(URL, "createObjectURL", createObjectURL);
  define(URL, "revokeObjectURL", revokeObjectURL);
  HTMLAnchorElement.prototype.click =
    anchorClick as unknown as typeof HTMLAnchorElement.prototype.click;
});
afterEach(() => {
  cleanup();
  window.open = original.open;
  define(URL, "createObjectURL", original.createObjectURL);
  define(URL, "revokeObjectURL", original.revokeObjectURL);
  HTMLAnchorElement.prototype.click = original.anchorClick;
});

describe("receipt PDF action", () => {
  it("opens the tab before requesting the receipt through the API", async () => {
    render(view());
    fireEvent.click(screen.getByRole("button", { name: "تنزيل الإيصال PDF" }));
    await waitFor(() => expect(tabs[0]!.location.href).toBe(OBJECT_URL));
    expect(h.pdf).toHaveBeenCalledWith(h.persona, "receipt-a");
    expect(open.mock.invocationCallOrder[0]).toBeLessThan(h.pdf.mock.invocationCallOrder[0]!);
  });

  it("announces progress and prevents duplicate clicks", async () => {
    const task = deferred();
    h.pdf.mockReturnValue(task.promise);
    render(view());
    const button = screen.getByRole("button");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveProperty("disabled", true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("جارٍ تجهيز الإيصال…");
    expect(h.pdf).toHaveBeenCalledTimes(1);
    await act(async () => task.resolve(file));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("closes the blank tab on refusal and offers a successful retry", async () => {
    h.pdf.mockRejectedValueOnce(new ApiError("forbidden"));
    render(view());
    fireEvent.click(screen.getByRole("button"));
    const retry = await screen.findByRole("button", { name: "إعادة محاولة تنزيل الإيصال" });
    expect(tabs[0]!.close).toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() => expect(tabs[1]!.location.href).toBe(OBJECT_URL));
    expect(h.pdf).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the fallback download when the browser blocks the popup", async () => {
    open.mockReturnValueOnce(null);
    render(view());
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(anchorClick).toHaveBeenCalled());
    const link = anchorClick.mock.contexts[0] as HTMLAnchorElement;
    expect(link.download).toBe("receipt-a.pdf");
    expect(link.getAttribute("href")).toBe(OBJECT_URL);
    expect(createObjectURL).toHaveBeenCalledWith(file);
  });

  it("closes on unmount and ignores a late successful response", async () => {
    const task = deferred();
    h.pdf.mockReturnValue(task.promise);
    const page = render(view());
    fireEvent.click(screen.getByRole("button"));
    page.unmount();
    expect(tabs[0]!.close).toHaveBeenCalled();
    await act(async () => task.resolve(file));
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("closes the pending tab during commit, before parent layout effects run", async () => {
    const task = deferred();
    h.pdf.mockReturnValue(task.promise);
    let closedDuringCommit = false;
    function CommitProbe({ visible }: { visible: boolean }) {
      useLayoutEffect(() => {
        if (!visible) closedDuringCommit = tabs[0]!.close.mock.calls.length > 0;
      }, [visible]);
      return visible ? <ReceiptPdfAction paymentId="receipt-a" /> : null;
    }
    const page = render(
      <I18nProvider manageDocument={false}>
        <CommitProbe visible />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button"));
    page.rerender(
      <I18nProvider manageDocument={false}>
        <CommitProbe visible={false} />
      </I18nProvider>,
    );
    expect(closedDuringCommit).toBe(true);
    await act(async () => task.resolve(file));
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("cancels the old receipt attempt without clearing a newer request", async () => {
    const old = deferred(),
      current = deferred();
    h.pdf.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const page = render(view());
    fireEvent.click(screen.getByRole("button"));
    page.rerender(view("receipt-b"));
    expect(tabs[0]!.close).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button"));
    await act(async () => old.resolve(file));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByRole("button")).toHaveProperty("disabled", true);
    await act(async () => current.resolve(file));
    expect(tabs[1]!.location.href).toBe(OBJECT_URL);
  });

  it("clears a previous receipt's error when the route changes", async () => {
    h.pdf.mockRejectedValueOnce(new ApiError("pdf_render_failed"));
    const page = render(view());
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("alert");
    page.rerender(view("receipt-b"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "تنزيل الإيصال PDF" })).toBeTruthy();
  });

  it("ignores a previous caller's response after the persona changes", async () => {
    const task = deferred();
    h.pdf.mockReturnValue(task.promise);
    const page = render(view());
    fireEvent.click(screen.getByRole("button"));
    h.persona = { ...h.persona, memberId: "two" };
    page.rerender(view());
    await act(async () => task.resolve(file));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByRole("button")).toHaveProperty("disabled", false);
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n-provider";
import { InvoicePdfAction } from "./invoice-pdf-action";

vi.mock("@/shared/api/api-provider", () => ({ useApi: () => ({ finance: {} }) }));
vi.mock("@/shared/persona/persona-provider", () => ({
  usePersona: () => ({ persona: { kind: "clinic_admin", clinicId: "synthetic", memberId: null } }),
  useSession: () => ({ isLoading: false, session: { membershipId: "synthetic" } }),
}));

// The action sits in a row like the page's: its gap is what a second child of the action would open.
function show() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider manageDocument={false}>
        <div className="flex flex-wrap items-center gap-2">
          <InvoicePdfAction invoiceId="synthetic-invoice" onErrorChange={() => {}} />
        </div>
      </I18nProvider>
    </QueryClientProvider>,
  );
}
afterEach(cleanup);

describe("the invoice PDF button on phones and screen readers", () => {
  it("the status region is there before the click, so 'Preparing' is announced", () => {
    show();
    const status = screen.getByRole("status");
    const button = screen.getByRole("button", { name: "تجهيز PDF" });
    expect(status).toHaveTextContent("");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(button).toHaveAttribute("aria-disabled", "false");
    expect(button).not.toHaveAttribute("aria-describedby");
  });

  it("is one item of the page's action row and takes no room beside the button at rest", () => {
    show();
    // The nearest div is the row: the action's own wrapper carries gap-2, so a class lookup finds it first.
    const row = screen.getByRole("button").closest("div");
    expect(row?.className).toBe("flex flex-wrap items-center gap-2");
    expect(row?.children).toHaveLength(1);
    // The action wraps its own items; the empty status region takes no room there either.
    const action = row?.firstElementChild;
    expect(action?.className).toBe("inline-flex flex-wrap items-center gap-2");
    expect(action?.children).toHaveLength(2);
    expect(screen.getByRole("status").className).toBe("text-sm text-muted-foreground");
  });

  it("the button is at least 44px tall below the sm breakpoint only", () => {
    show();
    const button = screen.getByRole("button");
    expect(button.classList.contains("max-sm:min-h-11")).toBe(true);
    expect(button.classList.contains("min-h-11")).toBe(false);
  });
});

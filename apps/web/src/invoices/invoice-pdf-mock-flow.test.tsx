import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { as, clinicIdAt, getState, resetMockData } from "@/shared/api/mock/mock-test-kit";
import { createMockFinance } from "@/shared/api/mock/mock-finance";
import { AR, fakeTab, pdfTest, renderPdf, statusRegion } from "./invoice-pdf-action.test-kit";

// The real mock adapter (pipeline on, test clock) with the harness around it.
vi.mock("@/shared/api/api-provider", () => ({ useApi: () => ({ finance: pdfTest.finance }) }));
vi.mock("@/shared/persona/persona-provider", () => ({
  usePersona: () => ({ persona: pdfTest.persona }),
  useSession: () => ({ isLoading: false, session: { membershipId: pdfTest.membershipId } }),
}));

const admin = () => as("clinic_admin");
const patientId = () => {
  const patient = getState().patients.find((p) => p.clinicId === clinicIdAt(0));
  if (!patient) throw new Error("seed");
  return patient.id;
};
const branchId = () => {
  const branch = getState().branches.find((b) => b.clinicId === clinicIdAt(0));
  if (!branch) throw new Error("seed");
  return branch.id;
};
const openedRows = () =>
  getState().clinicAudit.filter((row) => row.action === "invoice.pdf_opened").length;

/** The mock's finance with the pipeline on and the test's clock. */
function mockPdf(outcome?: "ready" | "corrupt") {
  return createMockFinance({ now: () => clock, readyAfterMs: 4_000, outcome });
}

async function issueInvoiceOn(pdf: ReturnType<typeof mockPdf>) {
  const invoice = await pdf.issue(
    admin(),
    {
      source: "manual",
      sourceId: null,
      patientId: patientId(),
      branchId: branchId(),
      lines: [
        {
          kind: "free",
          descriptionAr: "بند",
          descriptionEn: "Item",
          quantity: 1,
          unitPriceMinor: "1000",
          discount: null,
        },
      ],
      invoiceDiscount: null,
    },
    crypto.randomUUID(),
  );
  return invoice.id;
}

let clock = 0;

beforeEach(() => {
  resetMockData();
  clock = Date.now();
  // The real mock reads the seeded clinic: the persona must name it, not the kit's synthetic one.
  pdfTest.persona = { kind: "clinic_admin", clinicId: clinicIdAt(0), memberId: null };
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

describe("the PDF flow against the enabled mock pipeline", () => {
  it("requests, polls to ready, opens, and audits exactly one row for the file", async () => {
    const pdf = mockPdf();
    pdfTest.finance = pdf;
    const invoiceId = await issueInvoiceOn(pdf);
    const windowTab = fakeTab();
    vi.spyOn(window, "open").mockReturnValue(windowTab);
    renderPdf({ invoiceId });
    fireEvent.click(screen.getByRole("button", { name: AR.prepare }));
    expect(await screen.findByRole("button", { name: AR.stopWaiting })).toBeTruthy();
    expect(openedRows()).toBe(0);
    // The status is read on the timer, only after its interval, against the test's clock.
    clock += 2_000;
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(statusRegion()).toHaveTextContent(AR.stillPreparing);
    clock += 2_000;
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    const open = await screen.findByRole("button", { name: AR.open });
    // The open is one audit row; nothing before it wrote one.
    expect(openedRows()).toBe(0);
    fireEvent.click(open);
    await waitFor(() => expect(windowTab.location.href).toBe("blob:synthetic-pdf"));
    expect(openedRows()).toBe(1);
    const [row] = getState().clinicAudit.filter((r) => r.action === "invoice.pdf_opened");
    expect(row).toMatchObject({
      entity: "invoice",
      entityId: invoiceId,
      before: null,
      after: null,
    });
  });

  it("an edited invoice is a new generation: the old open asks for a new copy, which admits fresh work", async () => {
    const pdf = mockPdf();
    pdfTest.finance = pdf;
    const invoiceId = await issueInvoiceOn(pdf);
    // A fresh tab per open: the failed open closes its own, and the next open gets a new one.
    const tabs: Array<ReturnType<typeof fakeTab>> = [];
    vi.spyOn(window, "open").mockImplementation(() => {
      const next = fakeTab();
      tabs.push(next);
      return next;
    });
    renderPdf({ invoiceId });
    fireEvent.click(screen.getByRole("button", { name: AR.prepare }));
    await screen.findByRole("button", { name: AR.stopWaiting });
    clock += 4_000;
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await screen.findByRole("button", { name: AR.open });
    // The invoice moves under the ready file: the old generation is stale now.
    const version = getState().finance!.invoices.find((i) => i.id === invoiceId)!.version;
    await pdf.edit(admin(), invoiceId, version, {
      lines: [
        {
          kind: "free",
          descriptionAr: "بند",
          descriptionEn: "Item",
          quantity: 2,
          unitPriceMinor: "1000",
          discount: null,
        },
      ],
      invoiceDiscount: null,
    });
    fireEvent.click(screen.getByRole("button", { name: AR.open }));
    expect(await screen.findByRole("button", { name: AR.newCopy })).toBeTruthy();
    // «اطلب نسخة جديدة» requests the current generation; its own file opens after the wait.
    fireEvent.click(screen.getByRole("button", { name: AR.newCopy }));
    await screen.findByRole("button", { name: AR.stopWaiting });
    clock += 4_000;
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    fireEvent.click(await screen.findByRole("button", { name: AR.open }));
    await waitFor(() => expect(tabs.at(-1)?.location.href).toBe("blob:synthetic-pdf"));
    // The stale open wrote nothing; only the delivered file did.
    expect(openedRows()).toBe(1);
    expect(tabs).toHaveLength(2);
  });

  it("broken evidence answers the render-failed error in the page's own line", async () => {
    const pdf = mockPdf("corrupt");
    pdfTest.finance = pdf;
    const invoiceId = await issueInvoiceOn(pdf);
    renderPdf({ invoiceId });
    fireEvent.click(screen.getByRole("button", { name: AR.prepare }));
    await screen.findByRole("button", { name: AR.stopWaiting });
    clock += 4_000;
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(await screen.findByRole("button", { name: AR.retry })).toBeTruthy();
    expect(pdfTest.lastError).toBe("pdf_render_failed");
    // The flow rests: no request or open repeats itself.
    expect(openedRows()).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(openedRows()).toBe(0);
  });
});

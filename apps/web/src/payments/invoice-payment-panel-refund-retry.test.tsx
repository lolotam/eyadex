import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateRefundRequest, Invoice } from "@eyadex/contracts/finance";
import { ApiError } from "@/shared/api/api-error";
import { ar } from "@/shared/i18n/ar";
import { I18nProvider } from "@/shared/i18n/i18n-provider";
import { InvoicePaymentPanel } from "./invoice-payment-panel";

type RecordedRefund = {
  key: string;
  body: CreateRefundRequest;
  refundNumber: string;
};

const h = vi.hoisted(() => ({
  session: { permissions: [] as string[], allBranches: false, branchIds: [] as string[] },
  invoicePayments: vi.fn(),
  refund: vi.fn(),
  settings: { data: undefined } as Record<string, unknown>,
}));

vi.mock("@/shared/persona/persona-provider", () => ({
  useSession: () => ({ session: h.session }),
  usePersona: () => ({
    persona: { kind: "clinic_admin", clinicId: "c", memberId: null },
    ready: true,
  }),
}));
vi.mock("@/shared/api/api-provider", () => ({
  useApi: () => ({
    payments: {
      invoicePayments: h.invoicePayments,
      recordPayment: vi.fn(),
      applyCredit: vi.fn(),
      refund: h.refund,
    },
  }),
}));
vi.mock("@/shared/money/use-clinic-money", () => ({
  useFinanceSettings: () => h.settings,
}));

const BRANCH = "00000000-0000-7000-8000-000000000002";
const PATIENT = "00000000-0000-7000-8000-0000000000c1";
const PAYMENT = "00000000-0000-7000-8000-0000000000b1";

const invoice = {
  id: "00000000-0000-7000-8000-00000000000a",
  number: "TT-2026-000001",
  status: "issued",
  branchId: BRANCH,
  patientId: PATIENT,
  currency: "KWD",
  currencyExponent: 3,
  totalMinor: "5000",
  version: 1,
  settlement: { state: "paid", paidMinor: "5000", owedMinor: "0" },
} as unknown as Invoice;

const movements = [
  {
    kind: "payment",
    paymentId: PAYMENT,
    receiptNumber: "TT-R-2026-000001",
    method: "cash",
    amountMinor: "5000",
    refundableMinor: "4000",
    at: "2026-10-20T08:00:00.000Z",
  },
];

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const panel = (queries: QueryClient) => (
  <QueryClientProvider client={queries}>
    <I18nProvider>
      <InvoicePaymentPanel invoice={invoice} onChanged={() => undefined} />
    </I18nProvider>
  </QueryClientProvider>
);

const amountLabel = () => ar.payments.dialog.amount.replace("{currency}", "KWD");

const openRefundAndSubmit = async (amount: string, reason: string) => {
  const trigger = await screen.findByRole("button", { name: ar.payments.refund.action });
  await waitFor(() => expect(trigger).toBeEnabled());
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(amountLabel()), { target: { value: amount } });
  fireEvent.change(within(dialog).getByLabelText(ar.payments.refund.reason), {
    target: { value: reason },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: ar.payments.refund.submit }));
};

const closeDialog = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
};

/** Simulates the ApiClient boundary with idempotency replay per Idempotency-Key. */
const createRefundLedger = () => {
  const ledger = new Map<string, { fingerprint: string; refund: RecordedRefund }>();
  const recorded: RecordedRefund[] = [];
  let failNextAmbiguouslyAfterCommit = false;
  h.refund.mockImplementation(
    async (_persona: unknown, _invoiceId: string, body: CreateRefundRequest, key: string) => {
      const fingerprint = JSON.stringify(body);
      const existing = ledger.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new ApiError("idempotency_conflict");
        return { refund: { refundNumber: existing.refund.refundNumber } };
      }
      const entry: RecordedRefund = {
        key,
        body,
        refundNumber: `TT-RF-2026-00000${recorded.length + 1}`,
      };
      ledger.set(key, { fingerprint, refund: entry });
      recorded.push(entry);
      if (failNextAmbiguouslyAfterCommit) {
        failNextAmbiguouslyAfterCommit = false;
        throw new ApiError("unknown");
      }
      return { refund: { refundNumber: entry.refundNumber } };
    },
  );
  return {
    recorded,
    failNextAmbiguouslyAfterCommit: () => {
      failNextAmbiguouslyAfterCommit = true;
    },
  };
};

beforeEach(() => {
  h.settings = { data: undefined };
  h.session = {
    permissions: ["view:payments:clinic", "create:refunds:clinic"],
    allBranches: false,
    branchIds: [],
  };
  h.invoicePayments.mockReset();
  h.refund.mockReset();
  h.invoicePayments.mockResolvedValue({
    creditBalanceMinor: "0",
    movements,
    settlement: { state: "paid", paidMinor: "5000", owedMinor: "0" },
  });
});

afterEach(() => cleanup());

describe("unresolved refund retry identity through the payment panel", () => {
  it("replays the original key for ambiguous A after B succeeds, recording A once", async () => {
    const server = createRefundLedger();
    render(panel(client()));

    server.failNextAmbiguouslyAfterCommit();
    await openRefundAndSubmit("1.000", "partial refund");
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    await closeDialog();

    await openRefundAndSubmit("0.500", "partial refund");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await openRefundAndSubmit("1.000", "partial refund");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(h.refund).toHaveBeenCalledTimes(3);
    const keyA = h.refund.mock.calls[0]![3];
    const keyB = h.refund.mock.calls[1]![3];
    const keyARetry = h.refund.mock.calls[2]![3];
    expect(keyB).not.toBe(keyA);
    expect(keyARetry).toBe(keyA);
    expect(server.recorded).toHaveLength(2);
    expect(server.recorded.map((r) => r.body.amountMinor)).toEqual(["1000", "500"]);
  });

  it("uses a fresh key for a new identical A after the first A succeeded", async () => {
    const server = createRefundLedger();
    render(panel(client()));

    await openRefundAndSubmit("1.000", "partial refund");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await openRefundAndSubmit("1.000", "partial refund");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(h.refund).toHaveBeenCalledTimes(2);
    expect(h.refund.mock.calls[1]![3]).not.toBe(h.refund.mock.calls[0]![3]);
    expect(server.recorded).toHaveLength(2);
  });
});

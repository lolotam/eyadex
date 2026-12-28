import { beforeEach, describe, expect, it } from "vitest";
import { errorCodeOf } from "@/shared/api/api-error";
import { createMockApiClient } from "@/shared/api/mock/mock-adapter";
import { createMockFinance } from "@/shared/api/mock/mock-finance";
import { financeState, mockLogos } from "@/shared/api/mock/mock-finance-state";
import { pdfGeneration } from "@/shared/api/mock/mock-invoice-pdf-access";
import { getState, resetMockData } from "@/shared/api/mock/mock-store";
import type { StoredInvoice } from "@/shared/api/mock/mock-finance-state";

const { finance: off } = createMockApiClient();

const admin = () => ({
  kind: "clinic_admin" as const,
  clinicId: getState().clinics[0]!.id,
  memberId: null,
});

async function issueInvoice(): Promise<StoredInvoice> {
  const patient = getState().patients.find((p) => p.clinicId === admin().clinicId);
  const branch = getState().branches.find((b) => b.clinicId === admin().clinicId);
  if (!patient || !branch) throw new Error("seed");
  const invoice = await off.issue(
    admin(),
    {
      source: "manual",
      sourceId: null,
      patientId: patient.id,
      branchId: branch.id,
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
  const stored = financeState(getState()).invoices.find((row) => row.id === invoice.id);
  if (!stored) throw new Error("seed");
  return stored;
}

/** The refusal code of a call, or `"resolved"` when it did not refuse (never a silent unknown). */
const fails = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    return errorCodeOf(error);
  }
};

let clock = 0;
const on = () => createMockFinance({ now: () => clock, readyAfterMs: 4_000 });

beforeEach(() => {
  resetMockData();
  clock = Date.now();
});

describe("the display revision counts what the file shows", () => {
  it("the branch address and phone, the timezone, the commercial registration and the logo each make the file stale", async () => {
    const invoice = await issueInvoice();
    const branch = () => getState().branches.find((b) => b.id === invoice.branchId)!;
    const settings = () => financeState(getState()).clinics[admin().clinicId]!;
    // Each edit is judged against the revision just before it, so every fact moves it on its own.
    let current = pdfGeneration(getState(), invoice).revision;
    const edits: Array<[string, () => void]> = [
      [
        "branch address",
        () => {
          branch().address = "شارع تجريبي ٢، الدور الثاني";
        },
      ],
      [
        "branch phone",
        () => {
          branch().phone = "+0000000";
        },
      ],
      [
        "clinic timezone",
        () => {
          const clinic = getState().clinics[0]!;
          clinic.timezone = clinic.timezone === "Asia/Kuwait" ? "Africa/Cairo" : "Asia/Kuwait";
        },
      ],
      [
        "commercial registration",
        () => {
          settings().commercialRegNo = "١٢٣٤٥٦";
        },
      ],
      [
        "logo set",
        () => {
          settings().hasLogo = true;
          mockLogos.set(admin().clinicId, new Blob(["synthetic-logo-one"], { type: "image/png" }));
        },
      ],
      [
        "logo replaced",
        () => {
          mockLogos.set(
            admin().clinicId,
            new Blob(["synthetic-logo-two-longer"], { type: "image/png" }),
          );
        },
      ],
    ];
    for (const [what, edit] of edits) {
      edit();
      const after = pdfGeneration(getState(), invoice).revision;
      expect(after, `${what} must change the display revision`).not.toBe(current);
      current = after;
    }
  });

  it("a ready file goes stale when a displayed fact changes, and the open asks for a new copy", async () => {
    const pdf = on();
    const invoice = await issueInvoice();
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "reg-key")).toEqual({
      status: "pending",
    });
    clock += 4_000;
    expect(await pdf.invoicePdfStatus(admin(), invoice.id)).toEqual({ status: "ready" });
    financeState(getState()).clinics[admin().clinicId]!.commercialRegNo = "٧٧٧٨٨٨";
    expect(await fails(pdf.pdf(admin(), invoice.id))).toBe("pdf_request_required");
    expect(await pdf.invoicePdfStatus(admin(), invoice.id)).toEqual({ status: "request_required" });
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { errorCodeOf } from "@/shared/api/api-error";
import { createMockApiClient } from "@/shared/api/mock/mock-adapter";
import { createMockFinance } from "@/shared/api/mock/mock-finance";
import { getState, resetMockData } from "@/shared/api/mock/mock-store";

const { finance: off } = createMockApiClient();

const admin = () => ({
  kind: "clinic_admin" as const,
  clinicId: getState().clinics[0]!.id,
  memberId: null,
});

async function issueInvoice(): Promise<{ id: string; version: number }> {
  const invoice = await off.issue(
    admin(),
    {
      source: "manual",
      sourceId: null,
      patientId: firstPatient(),
      branchId: firstBranch(),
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
  return { id: invoice.id, version: invoice.version };
}

function firstPatient(): string {
  const patient = getState().patients.find((p) => p.clinicId === admin().clinicId);
  if (!patient) throw new Error("seed");
  return patient.id;
}

function firstBranch(): string {
  const branch = getState().branches.find((b) => b.clinicId === admin().clinicId);
  if (!branch) throw new Error("seed");
  return branch.id;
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
/** A finance with the pipeline explicitly on: its clock is the test's. */
const on = (outcome?: "ready" | "failed" | "cancelled" | "corrupt", readyAfterMs = 4_000) =>
  createMockFinance({ now: () => clock, readyAfterMs, outcome });

beforeEach(() => {
  resetMockData();
  clock = Date.now();
});

describe("the pipeline's admission slots", () => {
  it("ten ready files keep no slot: the next new job after the rate window succeeds", async () => {
    const pdf = on();
    const invoices: { id: string; version: number }[] = [];
    for (let i = 0; i < 10; i += 1) invoices.push(await issueInvoice());
    for (let i = 0; i < 10; i += 1) {
      expect(await pdf.requestInvoicePdf(admin(), invoices[i]!.id, `slot-key-${i}`)).toEqual({
        status: "pending",
      });
    }
    // The minute window closes; the ten files are ready and stay openable for their day.
    clock += 61_000;
    // A ready file is reusable: a new key reads its status and admits nothing.
    expect(await pdf.requestInvoicePdf(admin(), invoices[0]!.id, "replay-key")).toEqual({
      status: "ready",
    });
    // The next new job is admitted all the same: a ready file holds no slot.
    const eleventh = await issueInvoice();
    await expect(pdf.requestInvoicePdf(admin(), eleventh.id, "slot-key-10")).resolves.toEqual({
      status: "pending",
    });
  });
});

describe("the pipeline's claimed keys", () => {
  it("a corrupt ready refusal leaves a new key unconsumed: the key works for another invoice", async () => {
    const pdf = on("corrupt");
    const first = await issueInvoice();
    const other = await issueInvoice();
    expect(await pdf.requestInvoicePdf(admin(), first.id, "key-new")).toEqual({
      status: "pending",
    });
    clock += 4_000;
    // The work is ready and its evidence is broken: a new key gets the typed refusal.
    expect(await fails(pdf.requestInvoicePdf(admin(), first.id, "key-two"))).toBe(
      "pdf_render_failed",
    );
    // The refusal claimed nothing: the same new key still starts a request on another invoice.
    await expect(pdf.requestInvoicePdf(admin(), other.id, "key-two")).resolves.toEqual({
      status: "pending",
    });
  });
});

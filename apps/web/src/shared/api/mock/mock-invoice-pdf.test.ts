import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, errorCodeOf, isPdfUnavailable } from "@/shared/api/api-error";
import type { FinanceApi } from "@/shared/api/finance-client";
import { createMockApiClient } from "@/shared/api/mock/mock-adapter";
import { createMockFinance } from "@/shared/api/mock/mock-finance";
import { getState, resetMockData } from "@/shared/api/mock/mock-store";

// The routes' wait stands on the store's `delay`: a gate the tests hold and release, so a mutation
// can land "during" a call deterministically.
const gate = vi.hoisted(() => {
  const state = {
    current: Promise.resolve() as Promise<void>,
    release: null as (() => void) | null,
  };
  return {
    hold() {
      state.current = new Promise<void>((resolve) => {
        state.release = resolve;
      });
    },
    open() {
      state.release?.();
      state.release = null;
      state.current = Promise.resolve();
    },
    current: () => state.current,
  };
});
vi.mock("@/shared/api/mock/mock-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/shared/api/mock/mock-store")>();
  return { ...real, delay: () => gate.current() };
});

const { finance: off } = createMockApiClient();
const admin = () => ({
  kind: "clinic_admin" as const,
  clinicId: getState().clinics[0]!.id,
  memberId: null,
});
const receptionist = () => {
  const role = getState().roles.find(
    (r) => r.clinicId === admin().clinicId && r.systemKey === "receptionist",
  );
  const member = getState().members.find((m) => m.roleId === role?.id && m.status === "active");
  if (!member) throw new Error("seed");
  return { kind: "receptionist" as const, clinicId: admin().clinicId, memberId: member.id };
};
const patientId = () => {
  const patient = getState().patients.find((p) => p.clinicId === admin().clinicId);
  if (!patient) throw new Error("seed");
  return patient.id;
};
const branchId = (index = 0) => {
  const branch = getState().branches.filter((b) => b.clinicId === admin().clinicId)[index];
  if (!branch) throw new Error("seed");
  return branch.id;
};

async function issueInvoice(): Promise<{ id: string; version: number }> {
  const invoice = await off.issue(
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
  return { id: invoice.id, version: invoice.version };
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
const openedRows = () =>
  getState().clinicAudit.filter((row) => row.action === "invoice.pdf_opened").length;

let clock = 0;
/** A finance with the pipeline explicitly on: its clock is the test's. */
const on = (outcome?: "ready" | "failed" | "cancelled" | "corrupt", readyAfterMs = 4_000) =>
  createMockFinance({ now: () => clock, readyAfterMs, outcome });

beforeEach(() => {
  resetMockData();
  clock = Date.now();
  gate.open();
});

describe("the invoice PDF routes with the pipeline off (ADR-0044 §2)", () => {
  it("a request and a status answer only the pdf_unavailable marker", async () => {
    const invoice = await issueInvoice();
    const requestError = await off.requestInvoicePdf(admin(), invoice.id, crypto.randomUUID()).then(
      () => null,
      (error: unknown) => error,
    );
    expect(requestError).toBeInstanceOf(ApiError);
    expect(isPdfUnavailable(requestError)).toBe(true);
    expect((requestError as ApiError).details).toEqual({ code: "pdf_unavailable" });
    expect(await fails(off.invoicePdfStatus(admin(), invoice.id))).toBe("unknown");
    expect(openedRows()).toBe(0);
  });

  it("the synchronous open stays: one audit row per delivered file", async () => {
    const invoice = await issueInvoice();
    const file = await off.pdf(admin(), invoice.id);
    expect(file.type).toBe("application/pdf");
    const [row] = getState().clinicAudit.filter((r) => r.action === "invoice.pdf_opened");
    expect(row).toMatchObject({
      entity: "invoice",
      entityId: invoice.id,
      before: null,
      after: null,
    });
    // An edit that landed before the call is the current version: the new file is delivered again,
    // with its own audit row (the mid-wait edit is the recheck's case, not this route's).
    await off.edit(admin(), invoice.id, invoice.version, {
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
    const again = await off.pdf(admin(), invoice.id);
    expect(again.type).toBe("application/pdf");
    expect(openedRows()).toBe(2);
  });
});

describe("the invoice PDF pipeline, explicitly enabled", () => {
  it("requests, waits on the injected clock, opens once and audits only the open", async () => {
    const pdf = on();
    const invoice = await issueInvoice();
    const before = getState().clinicAudit.length;
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "key-1")).toEqual({
      status: "pending",
    });
    expect(await pdf.invoicePdfStatus(admin(), invoice.id)).toEqual({ status: "pending" });
    expect(openedRows()).toBe(0);
    clock += 4_000;
    // A different member and key reuse the same work instead of admitting again.
    expect(await pdf.requestInvoicePdf(receptionist(), invoice.id, "key-2")).toEqual({
      status: "ready",
    });
    const file = await pdf.pdf(receptionist(), invoice.id);
    expect(file.type).toBe("application/pdf");
    expect(openedRows()).toBe(1);
    expect(getState().clinicAudit.length - before).toBe(1);
  });

  it("a key replays the present status, conflicts on another invoice, and expires with the work", async () => {
    const pdf = on();
    const invoice = await issueInvoice();
    const other = await issueInvoice();
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "shared-key")).toEqual({
      status: "pending",
    });
    expect(await fails(pdf.requestInvoicePdf(admin(), other.id, "shared-key"))).toBe(
      "idempotency_conflict",
    );
    clock += 4_000;
    // A replayed key answers the present status and never starts a second job.
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "shared-key")).toEqual({
      status: "ready",
    });
    // After the ready file's day is gone the old key is not re-admitted; a fresh key is.
    clock += 24 * 60 * 60 * 1000;
    expect(await pdf.invoicePdfStatus(admin(), invoice.id)).toEqual({ status: "request_required" });
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "shared-key")).toEqual({
      status: "request_required",
    });
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "fresh-key")).toEqual({
      status: "pending",
    });
  });

  it("rejects a missing or empty key and an unknown or malformed invoice before any work", async () => {
    const pdf = on();
    const invoice = await issueInvoice();
    expect(await fails(pdf.requestInvoicePdf(admin(), invoice.id, ""))).toBe("validation");
    expect(await fails(pdf.requestInvoicePdf(admin(), invoice.id, "   "))).toBe("validation");
    expect(await fails(pdf.requestInvoicePdf(admin(), crypto.randomUUID(), "k"))).toBe("not_found");
    expect(await fails(pdf.requestInvoicePdf(admin(), "not-a-uuid", "k"))).toBe("not_found");
    expect(await fails(pdf.invoicePdfStatus(admin(), crypto.randomUUID()))).toBe("not_found");
    expect(openedRows()).toBe(0);
  });

  it("a file with no work yet asks for a request on both the status and the open", async () => {
    const pdf = on();
    const invoice = await issueInvoice();
    expect(await pdf.invoicePdfStatus(admin(), invoice.id)).toEqual({ status: "request_required" });
    expect(await fails(pdf.pdf(admin(), invoice.id))).toBe("pdf_request_required");
    // The pending file answers the open with the typed pending refusal, never bytes.
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "k")).toEqual({ status: "pending" });
    expect(await fails(pdf.pdf(admin(), invoice.id))).toBe("pdf_pending");
  });

  it("every outcome of the work answers its own status and its own open refusal", async () => {
    const invoice = await issueInvoice();
    for (const outcome of ["corrupt", "failed", "cancelled"] as const) {
      const pdf = on(outcome);
      expect(await pdf.requestInvoicePdf(admin(), invoice.id, `k-${outcome}`)).toEqual({
        status: "pending",
      });
      clock += 4_000;
      if (outcome === "corrupt") {
        expect(await fails(pdf.invoicePdfStatus(admin(), invoice.id))).toBe("pdf_render_failed");
      } else {
        expect(await pdf.invoicePdfStatus(admin(), invoice.id)).toEqual({ status: outcome });
      }
      // Broken evidence and a failed render are the server's fault; a cancelled file wants a request.
      expect(await fails(pdf.pdf(admin(), invoice.id))).toBe(
        outcome === "cancelled" ? "pdf_request_required" : "pdf_render_failed",
      );
    }
  });
});

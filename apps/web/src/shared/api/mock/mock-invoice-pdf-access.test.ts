import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, errorCodeOf } from "@/shared/api/api-error";
import type { Persona } from "@eyadex/contracts/session";
import { createMockApiClient } from "@/shared/api/mock/mock-adapter";
import { createMockFinance } from "@/shared/api/mock/mock-finance";
import { getState, resetMockData } from "@/shared/api/mock/mock-store";

/**
 * The routes' wait stands on the store's `delay`. By default it resolves at once; `plan` turns it
 * into a barrier the tests open in order, so a mutation can land inside one call's wait and not
 * inside another's (each `delay()` call consumes its plan entry in call order).
 */
const gate = vi.hoisted(() => {
  const state = {
    turns: null as number[] | null,
    waiters: [] as Array<{ need: number; resolve: () => void }>,
    turn: 0,
  };
  return {
    auto() {
      state.turns = null;
      state.turn = 0;
      for (const waiter of state.waiters.splice(0)) waiter.resolve();
    },
    plan(turns: number[]) {
      state.turns = [...turns];
      state.turn = 0;
      state.waiters = [];
    },
    open() {
      state.turn += 1;
      state.waiters = state.waiters.filter((waiter) => {
        if (waiter.need <= state.turn) {
          waiter.resolve();
          return false;
        }
        return true;
      });
    },
    delay(): Promise<void> {
      if (state.turns === null) return Promise.resolve();
      const need = (state.turns.shift() ?? 1) + state.turn;
      return new Promise<void>((resolve) => state.waiters.push({ need, resolve }));
    },
  };
});
vi.mock("@/shared/api/mock/mock-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/shared/api/mock/mock-store")>();
  return { ...real, delay: () => gate.delay() };
});

const { finance: off } = createMockApiClient();
const clinicId = () => getState().clinics[0]!.id;
const admin = (): Persona => ({ kind: "clinic_admin", clinicId: clinicId(), memberId: null });
const as = (kind: Persona["kind"]): Persona => ({ kind, clinicId: clinicId(), memberId: null });
const memberIdOf = (kind: Persona["kind"]): string => {
  const role = getState().roles.find((r) => r.clinicId === clinicId() && r.systemKey === kind);
  const member = getState().members.find((m) => m.roleId === role?.id && m.status === "active");
  if (!member) throw new Error("seed");
  return member.id;
};
const patientId = (index = 0) => {
  const patient = getState().patients.filter((p) => p.clinicId === clinicId())[index];
  if (!patient) throw new Error("seed");
  return patient.id;
};
const branchId = (index = 0) => {
  const branch = getState().branches.filter((b) => b.clinicId === clinicId())[index];
  if (!branch) throw new Error("seed");
  return branch.id;
};

async function issueInvoice(
  patient = patientId(),
  branch = branchId(),
): Promise<{ id: string; version: number }> {
  const invoice = await off.issue(
    admin(),
    {
      source: "manual",
      sourceId: null,
      patientId: patient,
      branchId: branch,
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
const on = () => createMockFinance({ now: () => clock, readyAfterMs: 4_000 });

beforeEach(() => {
  resetMockData();
  clock = Date.now();
  gate.auto();
});

describe("the guard order of the invoice PDF routes (ADR-0044 §5)", () => {
  it("refuses each earlier condition first, and no refusal writes a row", async () => {
    // The seeded doctors own many patients; this one belongs to nobody (beyond the seeded links).
    const invoice = await issueInvoice(patientId(20));
    const pdf = on();
    const deactivated = getState().members.find((m) => m.status === "deactivated")!;
    const cases: Array<[Persona, string]> = [
      [{ kind: "platform_admin", clinicId: null, memberId: null }, "forbidden"],
      [as("technician"), "forbidden"],
      // The view key is the gate: a doctor whose own-patient set misses this file sees nothing.
      [as("doctor"), "not_found"],
      [
        { kind: "clinic_admin", clinicId: getState().clinics[1]!.id, memberId: null },
        "module_disabled",
      ],
      [
        { kind: "clinic_admin", clinicId: getState().clinics[2]!.id, memberId: null },
        "subscription_blocked",
      ],
      [
        { kind: "receptionist", clinicId: clinicId(), memberId: deactivated.id },
        "account_disabled",
      ],
    ];
    const before = getState().clinicAudit.length;
    for (const [persona, code] of cases) {
      expect(await fails(pdf.requestInvoicePdf(persona, invoice.id, "k"))).toBe(code);
      expect(await fails(pdf.invoicePdfStatus(persona, invoice.id))).toBe(code);
    }
    // Expired clinic: judged on the call's own clock, from the expiry instant itself.
    getState().clinics[0]!.expiresAt = new Date(clock).toISOString();
    expect(await fails(pdf.invoicePdfStatus(admin(), invoice.id))).toBe("subscription_blocked");
    expect(getState().clinicAudit.length).toBe(before);
    expect(openedRows()).toBe(0);
  });

  it("an unknown, foreign or malformed invoice is not_found for an allowed viewer", async () => {
    const foreign = await issueInvoice();
    const db = getState();
    // Move one invoice into the other clinic: its id alone selects nothing across tenants.
    db.finance!.invoices.find((i) => i.id === foreign.id)!.clinicId = db.clinics[1]!.id;
    const pdf = on();
    expect(await fails(pdf.invoicePdfStatus(admin(), crypto.randomUUID()))).toBe("not_found");
    expect(await fails(pdf.invoicePdfStatus(admin(), "not-a-uuid"))).toBe("not_found");
    expect(await fails(pdf.invoicePdfStatus(admin(), foreign.id))).toBe("not_found");
    expect(openedRows()).toBe(0);
  });
});

describe("the strongest view scope of the PDF routes (no fall-through to own)", () => {
  function scopeMember(keys: string[]): Persona {
    const db = getState();
    const roleId = `role-strong-${db.roles.length}`;
    db.roles.push({
      id: roleId,
      clinicId: clinicId(),
      systemKey: null,
      nameAr: "قوي",
      nameEn: "Strong",
      isLocked: false,
      isActive: true,
      permissions: keys,
    });
    const memberId = `member-strong-${db.members.length}`;
    db.members.push({
      id: memberId,
      clinicId: clinicId(),
      userId: `user-strong-${db.members.length}`,
      fullName: "Strong Scope",
      email: "strong@example.test",
      roleId,
      allBranches: false,
      branchIds: [branchId(0)],
      status: "active",
      preferredLanguage: "ar",
      lastLoginAt: null,
      createdAt: new Date(clock).toISOString(),
    });
    return { kind: "clinic_admin", clinicId: clinicId(), memberId };
  }

  function ownAppointment(memberId: string, patient: string, branch: string): void {
    getState().appointments.push({
      id: `appt-own-${getState().appointments.length}`,
      clinicId: clinicId(),
      branchId: branch,
      patientId: patient,
      providerMembershipId: memberId,
      serviceId: null,
      startsAt: new Date(clock).toISOString(),
      endsAt: new Date(clock + 3_600_000).toISOString(),
      status: "completed",
      overbooked: false,
      cancelReason: null,
      cancelNote: null,
      createdAt: new Date(clock).toISOString(),
    });
  }

  it("a member whose strongest key is a denied branch is not saved by their own patients", async () => {
    const persona = scopeMember(["view:invoices:branch", "view:invoices:own"]);
    const memberId = persona.memberId!;
    ownAppointment(memberId, patientId(), branchId(1));
    const elsewhere = await issueInvoice(patientId(), branchId(1));
    const pdf = on();
    expect(await fails(pdf.invoicePdfStatus(persona, elsewhere.id))).toBe("not_found");
    // The same member reaches the same patient's invoice in their own branch.
    const inBranch = await issueInvoice(patientId(), branchId(0));
    expect(await pdf.invoicePdfStatus(persona, inBranch.id)).toEqual({
      status: "request_required",
    });
  });

  it("a doctor reads the invoice of their own patients through the own key", async () => {
    const memberId = memberIdOf("doctor");
    ownAppointment(memberId, patientId(), branchId(1));
    const invoice = await issueInvoice(patientId(), branchId(1));
    const pdf = on();
    expect(await pdf.invoicePdfStatus(as("doctor"), invoice.id)).toEqual({
      status: "request_required",
    });
    expect(await pdf.requestInvoicePdf(as("doctor"), invoice.id, "k-doc")).toEqual({
      status: "pending",
    });
    expect(openedRows()).toBe(0);
  });
});

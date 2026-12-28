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
const patientId = () => {
  const patient = getState().patients.find((p) => p.clinicId === clinicId());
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

describe("the access recheck after the wait (ADR-0044 §3)", () => {
  it("a change during the wait answers with its own code and discards the provisional outcome", async () => {
    const memberId = memberIdOf("receptionist");
    const featuresBefore = { ...getState().features[clinicId()]! };
    const expiresBefore = getState().clinics[0]!.expiresAt;
    const mutations: Array<{ mutate: () => void; undo: () => void; code: string }> = [
      // The membership itself is gone: account_disabled, not the status that was coming.
      {
        mutate: () => {
          getState().members.find((m) => m.id === memberId)!.status = "deactivated";
        },
        undo: () => {
          getState().members.find((m) => m.id === memberId)!.status = "active";
        },
        code: "account_disabled",
      },
      // The subscription ends exactly at the call's own clock: blocked from that instant.
      {
        mutate: () => {
          getState().clinics[0]!.expiresAt = new Date(clock).toISOString();
        },
        undo: () => {
          getState().clinics[0]!.expiresAt = expiresBefore;
        },
        code: "subscription_blocked",
      },
      {
        mutate: () => {
          getState().features[clinicId()] = { ...featuresBefore, finance: false };
        },
        undo: () => {
          getState().features[clinicId()] = { ...featuresBefore };
        },
        code: "module_disabled",
      },
      // The invoice leaves the caller's branch: the recheck's reach fails as not_found.
      {
        mutate: () => {
          getState().finance!.invoices.forEach((row) => {
            if (row.clinicId === clinicId()) row.branchId = branchId(1);
          });
        },
        undo: () => {
          getState().finance!.invoices.forEach((row) => {
            if (row.clinicId === clinicId()) row.branchId = branchId(0);
          });
        },
        code: "not_found",
      },
    ];
    // The persona is pinned to the membership: the guard must pass and the recheck decide.
    const persona: Persona = { kind: "receptionist", clinicId: clinicId(), memberId };
    for (const { mutate, undo, code } of mutations) {
      const invoice = await issueInvoice();
      const pdf = on();
      gate.plan([1]);
      const call = pdf.requestInvoicePdf(persona, invoice.id, `key-${code}`);
      mutate();
      gate.open();
      expect(await fails(call)).toBe(code);
      expect(openedRows()).toBe(0);
      undo();
      gate.auto();
    }
  });

  it("an edit during the download's wait is a version_conflict and no bytes are served", async () => {
    const invoice = await issueInvoice();
    const pdf = on();
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "k")).toEqual({ status: "pending" });
    clock += 4_000;
    // The download's pause waits two turns; the edit's write waits one, so it lands first.
    gate.plan([2, 1]);
    const open = pdf.pdf(admin(), invoice.id);
    const edit = off.edit(admin(), invoice.id, invoice.version, {
      lines: [
        {
          kind: "free",
          descriptionAr: "بند",
          descriptionEn: "Item",
          quantity: 3,
          unitPriceMinor: "1000",
          discount: null,
        },
      ],
      invoiceDiscount: null,
    });
    gate.open();
    await edit;
    gate.open();
    expect(await fails(open)).toBe("version_conflict");
    expect(openedRows()).toBe(0);
    gate.auto();
  });
});

describe("the per-member limiter of the request and status routes", () => {
  it("the eleventh request and the sixty-first status wait, then the window reopens", async () => {
    const invoice = await issueInvoice();
    const pdf = on();
    for (let i = 0; i < 10; i += 1) {
      expect(await pdf.requestInvoicePdf(admin(), invoice.id, `k-${i}`)).toEqual({
        status: "pending",
      });
    }
    const error = (await pdf.requestInvoicePdf(admin(), invoice.id, "k-11").then(
      () => null,
      (e: unknown) => e,
    )) as ApiError;
    expect(error.code).toBe("rate_limited");
    expect(error.details).toEqual({});
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    // The window is one minute from the first counted call; past it the member goes on — and the
    // work finished meanwhile, so the reused answer is the ready status.
    clock += 60_000;
    expect(await pdf.requestInvoicePdf(admin(), invoice.id, "k-12")).toEqual({ status: "ready" });
    for (let i = 0; i < 60; i += 1) await pdf.invoicePdfStatus(admin(), invoice.id);
    expect(await fails(pdf.invoicePdfStatus(admin(), invoice.id))).toBe("rate_limited");
  });
});

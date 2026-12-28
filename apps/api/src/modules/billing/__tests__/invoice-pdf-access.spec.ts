import type { Tx } from "@eyadex/db";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import { InvoicePdfAccess } from "../use-cases/invoice-pdf-access.ts";

const CLINIC = "0192aaaa-0000-7000-8000-000000000010";
const USER = "0192aaaa-0000-7000-8000-000000000020";
const MEMBER = "0192aaaa-0000-7000-8000-000000000030";
const BRANCH_D = "0192aaaa-0000-7000-8000-000000000040";
const BRANCH_R = "0192aaaa-0000-7000-8000-000000000041";
const PATIENT = "0192aaaa-0000-7000-8000-000000000050";
const INVOICE = "0192aaaa-0000-7000-8000-000000000060";
const NOW = new Date("2026-12-25T12:00:00.000Z");

type AccessRow = NonNullable<Awaited<ReturnType<InvoicePdfAccessReader["read"]>>>;

const actor: BillingActor = {
  clinicId: CLINIC,
  userId: USER,
  membershipId: MEMBER,
  permissions: ["view:invoices:clinic"],
  member: { all: true },
};

const accessRow = (overrides: Partial<AccessRow> = {}): AccessRow => ({
  membershipId: MEMBER,
  active: true,
  roleActive: true,
  clinicStatus: "active",
  expiresAt: "2027-01-01T00:00:00.000Z",
  subscriptionActive: true,
  financeEnabled: true,
  permissions: ["view:invoices:clinic"],
  allBranches: true,
  branchIds: [],
  ...overrides,
});

const invoiceOwner = { patientId: PATIENT, branchId: BRANCH_D };

function build(
  reads: (AccessRow | null)[],
  options: {
    own?: boolean;
    head?: { patient_id: string; branch_id: string; status: string; version: number } | null;
  } = {},
) {
  let index = 0;
  const tx = {
    execute: vi.fn(async () =>
      options.head === null
        ? []
        : [
            options.head ?? {
              patient_id: PATIENT,
              branch_id: BRANCH_D,
              status: "issued",
              version: 2,
            },
          ],
    ),
  } as unknown as Tx;
  const access: InvoicePdfAccessReader = {
    read: vi.fn(async () => {
      const value = reads[Math.min(index, reads.length - 1)] ?? null;
      index += 1;
      return value;
    }),
  };
  const patients = {
    access: vi.fn(async () => ({ exists: true, own: options.own ?? true })),
  } as unknown as BillingPatientReader;
  const useCase = new InvoicePdfAccess({ access, patients, clock: { now: () => NOW } });
  return { tx, access, patients, useCase };
}

const errorCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
};

describe("InvoicePdfAccess.recheck (Amendment 1)", () => {
  it("branch reach: denies not_found when the recheck sees no assigned branch", async () => {
    const s = build([
      accessRow({ permissions: ["view:invoices:branch"], allBranches: false, branchIds: [] }),
    ]);
    expect(await errorCode(s.useCase.recheck(s.tx, actor, invoiceOwner))).toBe("not_found");
    expect(s.patients.access).not.toHaveBeenCalled();
    expect(s.tx.execute).not.toHaveBeenCalled();
  });

  it("branch reach: resolves when the recheck still includes the invoice branch among others", async () => {
    const s = build([
      accessRow({
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [BRANCH_R, BRANCH_D],
      }),
    ]);
    expect(await errorCode(s.useCase.recheck(s.tx, actor, invoiceOwner))).toBe("ok");
    expect(s.patients.access).not.toHaveBeenCalled();
    expect(s.tx.execute).not.toHaveBeenCalled();
  });

  it("clinic reach: resolves without reading patient relationships or the invoice row", async () => {
    const s = build([accessRow({ permissions: ["view:invoices:clinic"], allBranches: true })]);
    expect(await errorCode(s.useCase.recheck(s.tx, actor, invoiceOwner))).toBe("ok");
    expect(s.patients.access).not.toHaveBeenCalled();
    expect(s.tx.execute).not.toHaveBeenCalled();
  });

  it("own reach: denies not_found when the second read narrows to a branch without the invoice", async () => {
    const s = build([
      accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
      accessRow({
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [BRANCH_R],
      }),
    ]);
    expect(await errorCode(s.useCase.recheck(s.tx, actor, invoiceOwner))).toBe("not_found");
    expect(s.access.read).toHaveBeenCalledTimes(2);
    expect(s.patients.access).toHaveBeenCalledTimes(1);
    expect(s.tx.execute).not.toHaveBeenCalled();
  });

  it("own reach: resolves when the second read answers clinic reach or a branch containing the invoice", async () => {
    const clinicSecond = build([
      accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
      accessRow({ permissions: ["view:invoices:clinic"], allBranches: true }),
    ]);
    expect(
      await errorCode(clinicSecond.useCase.recheck(clinicSecond.tx, actor, invoiceOwner)),
    ).toBe("ok");
    expect(clinicSecond.patients.access).toHaveBeenCalledTimes(1);
    expect(clinicSecond.tx.execute).not.toHaveBeenCalled();

    const branchSecond = build([
      accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
      accessRow({
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [BRANCH_D, BRANCH_R],
      }),
    ]);
    expect(
      await errorCode(branchSecond.useCase.recheck(branchSecond.tx, actor, invoiceOwner)),
    ).toBe("ok");
    expect(branchSecond.patients.access).toHaveBeenCalledTimes(1);
    expect(branchSecond.tx.execute).not.toHaveBeenCalled();
  });

  it.each([
    [
      "inactive member",
      { active: false, clinicStatus: "suspended", financeEnabled: false },
      "account_disabled",
    ],
    ["other membership", { membershipId: "other", clinicStatus: "suspended" }, "account_disabled"],
    [
      "suspended clinic",
      { clinicStatus: "suspended", financeEnabled: false, roleActive: false },
      "subscription_blocked",
    ],
    [
      "expired by clock",
      { expiresAt: NOW.toISOString(), financeEnabled: false },
      "subscription_blocked",
    ],
    [
      "expired by DB clock",
      { subscriptionActive: false, financeEnabled: false },
      "subscription_blocked",
    ],
    ["finance off", { financeEnabled: false, roleActive: false }, "module_disabled"],
    ["role inactive", { roleActive: false, permissions: [] }, "forbidden"],
    ["no invoice view key", { permissions: ["view:prices:clinic"] }, "forbidden"],
  ] as const)(
    "own reach: returns %s denial in plan order when the second read fails",
    async (_label, revoked, expected) => {
      const s = build([
        accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
        accessRow(revoked),
      ]);
      expect(await errorCode(s.useCase.recheck(s.tx, actor, invoiceOwner))).toBe(expected);
      expect(s.access.read).toHaveBeenCalledTimes(2);
      expect(s.patients.access).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      "inactive member",
      { active: false, permissions: ["view:invoices:branch"], allBranches: false, branchIds: [] },
      "account_disabled",
    ],
    [
      "suspended clinic",
      {
        clinicStatus: "suspended",
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [],
      },
      "subscription_blocked",
    ],
    [
      "finance off",
      {
        financeEnabled: false,
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [],
      },
      "module_disabled",
    ],
    [
      "role inactive",
      {
        roleActive: false,
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [],
      },
      "forbidden",
    ],
    ["no key", { permissions: [], allBranches: false, branchIds: [] }, "forbidden"],
  ] as const)(
    "refusal order inside recheck: %s wins over an out-of-reach invoice",
    async (_label, row, expected) => {
      const s = build([accessRow(row)]);
      expect(await errorCode(s.useCase.recheck(s.tx, actor, invoiceOwner))).toBe(expected);
      expect(s.patients.access).not.toHaveBeenCalled();
      expect(s.tx.execute).not.toHaveBeenCalled();
    },
  );
});

describe("InvoicePdfAccess.authorize own row (Amendment 1)", () => {
  it("denies not_found when the second read narrows from own to another branch", async () => {
    const s = build([
      accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
      accessRow({
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [BRANCH_R],
      }),
    ]);
    expect(await errorCode(s.useCase.authorize(s.tx, actor, INVOICE))).toBe("not_found");
    expect(s.access.read).toHaveBeenCalledTimes(2);
    expect(s.patients.access).toHaveBeenCalledTimes(1);
  });

  it("resolves when the second read answers clinic reach or a branch containing the invoice", async () => {
    const clinicSecond = build([
      accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
      accessRow({ permissions: ["view:invoices:clinic"], allBranches: true }),
    ]);
    expect(await errorCode(clinicSecond.useCase.authorize(clinicSecond.tx, actor, INVOICE))).toBe(
      "ok",
    );

    const branchSecond = build([
      accessRow({ permissions: ["view:invoices:own"], allBranches: false, branchIds: [] }),
      accessRow({
        permissions: ["view:invoices:branch"],
        allBranches: false,
        branchIds: [BRANCH_D],
      }),
    ]);
    expect(await errorCode(branchSecond.useCase.authorize(branchSecond.tx, actor, INVOICE))).toBe(
      "ok",
    );
  });
});

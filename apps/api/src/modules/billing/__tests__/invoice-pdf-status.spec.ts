import type { Database, Tx } from "@eyadex/db";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type { InvoicePdfStateReader, PdfStateFacts } from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { InvoicePdfStatusReads } from "../queries/invoice-pdf-status.ts";

const CLINIC = "0192aaaa-0000-7000-8000-000000000010";
const USER = "0192aaaa-0000-7000-8000-000000000020";
const MEMBER = "0192aaaa-0000-7000-8000-000000000030";
const BRANCH = "0192aaaa-0000-7000-8000-000000000040";
const PATIENT = "0192aaaa-0000-7000-8000-000000000050";
const INVOICE = "0192aaaa-0000-7000-8000-000000000060";
const NOW = new Date("2026-12-25T12:00:00.000Z");

type AccessRow = NonNullable<Awaited<ReturnType<InvoicePdfAccessReader["read"]>>>;

const baseActor = (overrides: Partial<BillingActor> = {}): BillingActor => ({
  clinicId: CLINIC,
  userId: USER,
  membershipId: MEMBER,
  permissions: ["view:invoices:clinic"],
  member: { all: true },
  ...overrides,
});

const baseAccess = (overrides: Partial<AccessRow> = {}): AccessRow => ({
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

const validFacts = (overrides: Partial<PdfStateFacts> = {}): PdfStateFacts => ({
  live: { jobId: "0192aaaa-0000-7000-8000-000000000070", status: "ready" },
  terminal: null,
  evidence: {
    artifactReady: true,
    uploadPublished: true,
    attemptMatches: true,
    fenceMatches: true,
    writerStopped: true,
    keyDeterministic: true,
    keyVersionPositive: true,
    byteLengthInRange: true,
    expiryMirrored: true,
    expiryFuture: true,
    jobQuiescent: true,
  },
  ...overrides,
});

const setup = (
  options: {
    ownerRow?: { patient_id: string; branch_id: string; status: string; version: number } | null;
    access?: InvoicePdfAccessReader["read"];
    visible?: boolean;
    patientRev?: string | null;
    headerRev?: { clinic: string; branch: string } | null;
    facts?: PdfStateFacts;
  } = {},
) => {
  const calls: string[] = [];
  const ownerRow =
    options.ownerRow === undefined
      ? { patient_id: PATIENT, branch_id: BRANCH, status: "issued", version: 3 }
      : options.ownerRow;
  const tx = {
    execute: vi.fn(async () => {
      calls.push("invoice");
      return ownerRow === null ? [] : [ownerRow];
    }),
  } as unknown as Tx;
  const db = {
    withTenant: vi.fn(async (clinicId: string, fn: (t: Tx) => Promise<unknown>) => {
      calls.push(`withTenant:${clinicId}`);
      return fn(tx);
    }),
  } as unknown as Database;
  const access: InvoicePdfAccessReader = {
    read: vi.fn(async (t: Tx, clinicId: string, userId: string) => {
      calls.push("access");
      return options.access ? options.access(t, clinicId, userId) : baseAccess();
    }),
  };
  const patients = {
    access: vi.fn(async () => {
      calls.push("ownVisible");
      return { exists: true, own: options.visible ?? true };
    }),
  } as unknown as BillingPatientReader;
  const patientRevision: PdfPatientRevision = {
    read: vi.fn(async () => {
      calls.push("patientRevision");
      return options.patientRev === undefined ? "5" : options.patientRev;
    }),
    lockShared: vi.fn(async () => {
      throw new Error("status must use the unlocked read, not lockShared");
    }),
  };
  const headerRevisions: PdfHeaderRevisions = {
    read: vi.fn(async () => {
      calls.push("headerReadLocked");
      throw new Error("status must use unlocked peek, not read");
    }),
    peek: vi.fn(async () => {
      calls.push("headerPeek");
      return options.headerRev === undefined ? { clinic: "2", branch: "4" } : options.headerRev;
    }),
  };
  const state: InvoicePdfStateReader = {
    read: vi.fn(async () => {
      calls.push("state");
      return options.facts ?? validFacts();
    }),
  };
  const reads = new InvoicePdfStatusReads({
    db,
    access,
    patients,
    patientRevision,
    headerRevisions,
    state,
    rendererRevision: "test-v1",
    clock: { now: () => NOW },
  });
  return { reads, calls, access, state, headerRevisions };
};

const apiCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    if (error instanceof ApiError)
      return { code: error.code, status: error.status, details: error.details };
    throw error;
  }
};

describe("InvoicePdfStatusReads orchestration with fakes (P1)", () => {
  it("reads unlocked revisions, builds the trusted generation, and rechecks access after state", async () => {
    const s = setup();
    const result = await s.reads.status(baseActor(), INVOICE);
    expect(result).toEqual({ status: "ready" });
    expect(s.headerRevisions.read).not.toHaveBeenCalled();
    expect(s.state.read).toHaveBeenCalledWith(expect.anything(), {
      clinicId: CLINIC,
      invoiceId: INVOICE,
      version: 3,
      revision: "test-v1:2:4:5",
    });
    expect(s.calls).toEqual([
      `withTenant:${CLINIC}`,
      "access",
      "invoice",
      "patientRevision",
      "headerPeek",
      "state",
      "access",
    ]);
  });

  it("denies in exact InvoicePdfAccess order before reading invoice or state", async () => {
    const cases: [string, Partial<AccessRow> | null, string][] = [
      ["missing", null, "account_disabled"],
      [
        "inactive",
        { active: false, clinicStatus: "suspended", financeEnabled: false },
        "account_disabled",
      ],
      [
        "other member",
        { membershipId: "other-member", clinicStatus: "suspended" },
        "account_disabled",
      ],
      [
        "suspended",
        { clinicStatus: "suspended", financeEnabled: false, roleActive: false },
        "subscription_blocked",
      ],
      [
        "expired clock",
        { expiresAt: NOW.toISOString(), financeEnabled: false },
        "subscription_blocked",
      ],
      ["expired DB", { subscriptionActive: false, financeEnabled: false }, "subscription_blocked"],
      ["finance off", { financeEnabled: false, roleActive: false }, "module_disabled"],
      ["role inactive", { roleActive: false, permissions: [] }, "forbidden"],
      ["no key", { permissions: ["view:prices:clinic"] }, "forbidden"],
    ];
    for (const [label, row, expected] of cases) {
      const s = setup({ access: async () => (row === null ? null : baseAccess(row)) });
      expect(await apiCode(s.reads.status(baseActor(), INVOICE)), label).toMatchObject({
        code: expected,
      });
      expect(s.state.read, label).not.toHaveBeenCalled();
    }
  });

  it("returns not_found when invoice head, patient revision or header revision is missing", async () => {
    for (const opts of [{ ownerRow: null }, { patientRev: null }, { headerRev: null }]) {
      const s = setup(opts);
      expect(await apiCode(s.reads.status(baseActor(), INVOICE))).toMatchObject({
        code: "not_found",
        status: 404,
      });
      expect(s.state.read).not.toHaveBeenCalled();
    }
  });

  it("maps invalid_ready to sanitized 503 pdf_render_failed with no details", async () => {
    const s = setup({ facts: validFacts({ evidence: null }) });
    expect(await apiCode(s.reads.status(baseActor(), INVOICE))).toEqual({
      code: "pdf_render_failed",
      status: 503,
      details: undefined,
    });
  });

  it.each([
    ["inactive member", { active: false }, "account_disabled"],
    ["other membership", { membershipId: "changed" }, "account_disabled"],
    ["expired by DB clock", { subscriptionActive: false }, "subscription_blocked"],
    ["finance off", { financeEnabled: false }, "module_disabled"],
    ["role inactive", { roleActive: false }, "forbidden"],
  ] as const)(
    "rejects when the final access read after state sees %s",
    async (_label, revoked, expected) => {
      let readsCount = 0;
      const s = setup({
        access: async () => {
          readsCount += 1;
          return readsCount === 1 ? baseAccess() : baseAccess(revoked);
        },
      });
      expect(await apiCode(s.reads.status(baseActor(), INVOICE))).toMatchObject({ code: expected });
      expect(s.state.read).toHaveBeenCalledTimes(1);
      expect(s.access.read).toHaveBeenCalledTimes(2);
    },
  );

  it("reads access once more after own visibility check succeeds", async () => {
    let readsCount = 0;
    const s = setup({
      access: async () => {
        readsCount += 1;
        return baseAccess({
          permissions: ["view:invoices:own"],
          allBranches: false,
          branchIds: [],
        });
      },
      visible: true,
    });
    expect(await s.reads.status(baseActor(), INVOICE)).toEqual({ status: "ready" });
    expect(s.calls).toEqual([
      `withTenant:${CLINIC}`,
      "access",
      "invoice",
      "ownVisible",
      "access",
      "patientRevision",
      "headerPeek",
      "state",
      "access",
      "ownVisible",
      "access",
    ]);
    expect(readsCount).toBe(4);
  });

  it("denies when the post-ownVisible access check sees revocation even though ownVisible returned true", async () => {
    let readsCount = 0;
    const s = setup({
      access: async () => {
        readsCount += 1;
        return baseAccess({
          permissions: ["view:invoices:own"],
          allBranches: false,
          branchIds: [],
          roleActive: readsCount === 1,
        });
      },
      visible: true,
    });
    expect(await apiCode(s.reads.status(baseActor(), INVOICE))).toMatchObject({
      code: "forbidden",
    });
    expect(s.state.read).not.toHaveBeenCalled();
  });
});

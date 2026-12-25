import type { Database, Tx } from "@eyadex/db";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type { InvoicePdfStateReader } from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { SubmitInvoicePdf } from "../use-cases/submit-invoice-pdf/submit-invoice-pdf.ts";
import { sqlTextOf } from "./invoice-pdf-request-fixtures.ts";

const CLINIC = "0192cccc-0000-7000-8000-000000000010";
const USER = "0192cccc-0000-7000-8000-000000000020";
const MEMBER = "0192cccc-0000-7000-8000-000000000030";
const BRANCH = "0192cccc-0000-7000-8000-000000000040";
const OTHER_BRANCH = "0192cccc-0000-7000-8000-000000000041";
const PATIENT = "0192cccc-0000-7000-8000-000000000050";
const OTHER_PATIENT = "0192cccc-0000-7000-8000-000000000051";
const INVOICE = "0192cccc-0000-7000-8000-000000000060";
const JOB = "0192cccc-0000-7000-8000-000000000070";
const KEY = "idem-src-1";
const NOW = new Date("2026-12-25T12:00:00.000Z");

const actor = (): BillingActor => ({
  clinicId: CLINIC,
  userId: USER,
  membershipId: MEMBER,
  permissions: ["view:invoices:clinic"],
  member: { all: true },
});

interface SourceFault {
  lockPatientOk?: boolean;
  lockedPatientId?: string;
  lockedBranchId?: string;
  header?: { clinic: string; branch: string } | null;
  patientRev?: string | null;
}

const setup = (fault: SourceFault = {}) => {
  const calls: string[] = [];
  const exec = vi.fn(async (query: unknown) => {
    const text = sqlTextOf(query);
    if (/FROM invoices/i.test(text) && /FOR UPDATE/i.test(text)) {
      calls.push("lockInvoice");
      return [
        {
          id: INVOICE,
          patient_id: fault.lockedPatientId ?? PATIENT,
          branch_id: fault.lockedBranchId ?? BRANCH,
          status: "issued",
          version: 2,
        },
      ];
    }
    if (/FROM invoices/i.test(text)) {
      calls.push("invoiceHead");
      return [{ patient_id: PATIENT, branch_id: BRANCH, status: "issued", version: 1 }];
    }
    if (/INSERT INTO clinic_idempotency_keys/i.test(text)) {
      calls.push("claimInsert");
      return [{ id: "key-1" }];
    }
    if (/pg_advisory_xact_lock/i.test(text)) calls.push("advisoryLock");
    if (/INSERT INTO invoice_pdf_jobs/i.test(text)) calls.push("insertJob");
    if (/UPDATE clinic_idempotency_keys SET response/i.test(text)) calls.push("completeKey");
    return [];
  });
  const tx = {
    execute: exec,
    transaction: vi.fn(async (fn: (s: Tx) => Promise<unknown>) =>
      fn({ execute: exec } as unknown as Tx),
    ),
  } as unknown as Tx;
  const db = {
    withTenant: vi.fn(async (_c: string, fn: (t: Tx) => Promise<unknown>) => fn(tx)),
  } as unknown as Database;
  const access: InvoicePdfAccessReader = {
    read: vi.fn(async () => ({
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
    })),
  };
  const patients = {
    access: vi.fn(async () => ({ exists: true, own: true })),
    lockForInvoice: vi.fn(async () => {
      calls.push("lockPatient");
      return fault.lockPatientOk ?? true;
    }),
  } as unknown as BillingPatientReader;
  const patientRevision: PdfPatientRevision = {
    read: vi.fn(async () => {
      calls.push("patientRevision");
      return "patientRev" in fault ? (fault.patientRev ?? null) : "3";
    }),
    lockShared: vi.fn(async () => {
      throw new Error("submit must read the patient revision with read(), not lockShared()");
    }),
  };
  const headerRevisions: PdfHeaderRevisions = {
    read: vi.fn(async () => {
      calls.push("headerLock");
      return "header" in fault ? (fault.header ?? null) : { clinic: "1", branch: "2" };
    }),
    peek: vi.fn(async () => null),
  };
  const state: InvoicePdfStateReader = { read: vi.fn() };
  const useCase = new SubmitInvoicePdf({
    db,
    access,
    patients,
    patientRevision,
    headerRevisions,
    state,
    rendererRevision: "test-v1",
    clock: { now: () => NOW },
    ids: { newId: () => JOB },
  });
  return { useCase, calls };
};

const apiErrorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (err) {
    if (err instanceof ApiError) return { code: err.code, status: err.status };
    throw err;
  }
};

describe("SubmitInvoicePdf defensive source checks under the lock", () => {
  it.each<[string, SourceFault]>([
    ["lockForInvoice returns false", { lockPatientOk: false }],
    ["locked invoice has another patient", { lockedPatientId: OTHER_PATIENT }],
    ["locked invoice has another branch", { lockedBranchId: OTHER_BRANCH }],
    ["header revision is missing under lock", { header: null }],
    ["patient revision is missing under lock", { patientRev: null }],
  ])("answers 404 not_found and admits nothing when %s", async (_label, fault) => {
    const s = setup(fault);
    expect(await apiErrorOf(s.useCase.submit(actor(), INVOICE, KEY))).toEqual({
      code: "not_found",
      status: 404,
    });
    expect(s.calls).not.toContain("advisoryLock");
    expect(s.calls).not.toContain("insertJob");
    expect(s.calls).not.toContain("completeKey");
  });
});

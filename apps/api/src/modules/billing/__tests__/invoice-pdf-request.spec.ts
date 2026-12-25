import type { Database, Tx } from "@eyadex/db";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import { requestHash } from "../../../shared/idempotency.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type { InvoicePdfStateReader, PdfStateFacts } from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { SubmitInvoicePdf } from "../use-cases/submit-invoice-pdf/submit-invoice-pdf.ts";
import { sqlTextOf } from "./invoice-pdf-request-fixtures.ts";

const CLINIC = "0192bbbb-0000-7000-8000-000000000010";
const USER = "0192bbbb-0000-7000-8000-000000000020";
const MEMBER = "0192bbbb-0000-7000-8000-000000000030";
const BRANCH = "0192bbbb-0000-7000-8000-000000000040";
const PATIENT = "0192bbbb-0000-7000-8000-000000000050";
const INVOICE = "0192bbbb-0000-7000-8000-000000000060";
const JOB = "0192bbbb-0000-7000-8000-000000000070";
const KEY = "idem-unit-1";
const NOW = new Date("2026-12-25T12:00:00.000Z");

type AccessRow = NonNullable<Awaited<ReturnType<InvoicePdfAccessReader["read"]>>>;

const actor = (): BillingActor => ({
  clinicId: CLINIC,
  userId: USER,
  membershipId: MEMBER,
  permissions: ["view:invoices:clinic"],
  member: { all: true },
});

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

const readyFacts = (): PdfStateFacts => ({
  live: { jobId: JOB, status: "ready" },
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
});

const paramsOf = (query: unknown): unknown[] =>
  !query || typeof query !== "object" || !("queryChunks" in query)
    ? []
    : (query as { queryChunks: unknown[] }).queryChunks
        .filter((c) => !(c && typeof c === "object" && c.constructor?.name === "StringChunk"))
        .map((c) => (c && typeof c === "object" && "encoder" in c && "value" in c ? c.value : c));

interface SetupOpts {
  claim?: "new" | "replay" | "conflict";
  replayResponse?: unknown;
  admission?: "admitted" | "existing" | "saturated";
  facts?: PdfStateFacts;
  access?: (n: number) => AccessRow | null;
}

const setup = (opts: SetupOpts = {}) => {
  const calls: string[] = [];
  const sqlLog: { text: string; params: unknown[] }[] = [];
  let accessCount = 0;

  const exec = vi.fn(async (query: unknown) => {
    const text = sqlTextOf(query);
    sqlLog.push({ text, params: paramsOf(query) });
    if (/audit_log/i.test(text)) throw new Error("unexpected audit write");
    if (/FROM invoices/i.test(text) && /FOR UPDATE/i.test(text)) {
      calls.push("lockInvoice");
      return [
        { id: INVOICE, patient_id: PATIENT, branch_id: BRANCH, status: "issued", version: 2 },
      ];
    }
    if (/FROM invoices/i.test(text)) {
      calls.push("invoiceHead");
      return [{ patient_id: PATIENT, branch_id: BRANCH, status: "issued", version: 2 }];
    }
    if (/INSERT INTO clinic_idempotency_keys/i.test(text)) {
      calls.push("claimInsert");
      return (opts.claim ?? "new") === "new" ? [{ id: "key-1" }] : [];
    }
    if (/SELECT request_hash, response FROM clinic_idempotency_keys/i.test(text)) {
      calls.push("claimSelect");
      return opts.claim === "conflict"
        ? [{ request_hash: "different", response: null }]
        : [
            {
              request_hash: requestHash({ invoiceId: INVOICE }),
              response: opts.replayResponse ?? { invoiceId: INVOICE },
            },
          ];
    }
    if (/UPDATE clinic_idempotency_keys SET response/i.test(text)) {
      calls.push("completeKey");
      return [];
    }
    if (/pg_advisory_xact_lock/i.test(text)) {
      calls.push("advisoryLock");
      return [];
    }
    if (/SELECT id FROM invoice_pdf_jobs/i.test(text)) {
      calls.push("admitExistingCheck");
      return opts.admission === "existing" ? [{ id: JOB }] : [];
    }
    if (/UPDATE invoice_pdf_jobs SET status='superseded'/i.test(text)) {
      calls.push("supersede");
      return [];
    }
    if (/generate_series\(1,10\)/i.test(text)) {
      calls.push("pickSlot");
      return opts.admission === "saturated" ? [] : [{ slot: 1 }];
    }
    if (/INSERT INTO invoice_pdf_jobs/i.test(text)) {
      calls.push("insertJob");
      return [];
    }
    return [];
  });

  const tx = {
    execute: exec,
    transaction: vi.fn(async (fn: (s: Tx) => Promise<unknown>) =>
      fn({ execute: exec } as unknown as Tx),
    ),
  } as unknown as Tx;
  const db = {
    withTenant: vi.fn(async (clinicId: string, fn: (t: Tx) => Promise<unknown>) => {
      calls.push(`withTenant:${clinicId}`);
      return fn(tx);
    }),
  } as unknown as Database;
  const access: InvoicePdfAccessReader = {
    read: vi.fn(async () => {
      accessCount += 1;
      calls.push("access");
      return opts.access ? opts.access(accessCount) : accessRow();
    }),
  };
  const patients = {
    access: vi.fn(async () => ({ exists: true, own: true })),
    lockForInvoice: vi.fn(async () => (calls.push("lockPatient"), true)),
  } as unknown as BillingPatientReader;
  const patientRevision: PdfPatientRevision = {
    read: vi.fn(async () => (calls.push("patientRevision"), "3")),
    lockShared: vi.fn(async () => {
      throw new Error("submit must read the patient revision with read(), not lockShared()");
    }),
  };
  const headerRevisions: PdfHeaderRevisions = {
    read: vi.fn(async () => (calls.push("headerLock"), { clinic: "1", branch: "2" })),
    peek: vi.fn(async () => {
      throw new Error("submit must lock header revisions with read(), not peek()");
    }),
  };
  const state: InvoicePdfStateReader = {
    read: vi.fn(async () => (calls.push("stateRead"), opts.facts ?? readyFacts())),
  };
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
  return { useCase, calls, sqlLog, state, access };
};

const apiErrorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (err) {
    if (err instanceof ApiError)
      return { code: err.code, status: err.status, details: err.details };
    throw err;
  }
};

describe("SubmitInvoicePdf orchestration with fakes", () => {
  const expectedNew = `withTenant:${CLINIC},access,invoiceHead,claimInsert,lockPatient,patientRevision,lockInvoice,headerLock,advisoryLock,admitExistingCheck,supersede,pickSlot,insertJob,completeKey,access`;

  it("admits a new key, stores only { invoiceId }, and rechecks access after key completion", async () => {
    const s = setup({ claim: "new", admission: "admitted" });
    expect(await s.useCase.submit(actor(), INVOICE, KEY)).toEqual({ status: "pending" });
    expect(s.calls.join(",")).toBe(expectedNew);
    const complete = s.sqlLog.find((e) =>
      /UPDATE clinic_idempotency_keys SET response/i.test(e.text),
    );
    expect(complete?.params).toContain(JSON.stringify({ invoiceId: INVOICE }));
    expect(s.sqlLog.some((e) => /audit_log/i.test(e.text))).toBe(false);
  });

  it("projects existing work on a new key and completes the key before final recheck", async () => {
    const s = setup({ claim: "new", admission: "existing", facts: readyFacts() });
    expect(await s.useCase.submit(actor(), INVOICE, KEY)).toEqual({ status: "ready" });
    expect(s.calls).toEqual([
      `withTenant:${CLINIC}`,
      "access",
      "invoiceHead",
      "claimInsert",
      "lockPatient",
      "patientRevision",
      "lockInvoice",
      "headerLock",
      "advisoryLock",
      "admitExistingCheck",
      "stateRead",
      "completeKey",
      "access",
    ]);
  });

  it("throws pdf_busy inside the transaction when saturated and does not complete the key", async () => {
    const s = setup({ claim: "new", admission: "saturated" });
    expect(await apiErrorOf(s.useCase.submit(actor(), INVOICE, KEY))).toEqual({
      code: "pdf_busy",
      status: 503,
      details: undefined,
    });
    expect(s.calls).not.toContain("completeKey");
    expect(s.calls).not.toContain("insertJob");
  });

  it("returns idempotency_conflict on claim conflict without locking or admitting", async () => {
    const s = setup({ claim: "conflict" });
    expect(await apiErrorOf(s.useCase.submit(actor(), INVOICE, KEY))).toMatchObject({
      code: "idempotency_conflict",
      status: 409,
    });
    expect(s.calls).not.toContain("lockPatient");
    expect(s.calls).not.toContain("advisoryLock");
    expect(s.calls).not.toContain("completeKey");
  });

  it("replays without admitting, takes source locks, projects state, and rechecks access", async () => {
    const s = setup({
      claim: "replay",
      replayResponse: { invoiceId: INVOICE },
      facts: readyFacts(),
    });
    expect(await s.useCase.submit(actor(), INVOICE, KEY)).toEqual({ status: "ready" });
    expect(s.calls).toEqual([
      `withTenant:${CLINIC}`,
      "access",
      "invoiceHead",
      "claimInsert",
      "claimSelect",
      "lockPatient",
      "patientRevision",
      "lockInvoice",
      "headerLock",
      "stateRead",
      "access",
    ]);
    expect(s.calls).not.toContain("advisoryLock");
    expect(s.calls).not.toContain("insertJob");
    expect(s.calls).not.toContain("completeKey");
  });

  it("denies when access is revoked during admission or completion waits", async () => {
    const s = setup({
      claim: "new",
      admission: "admitted",
      access: (n) => (n === 1 ? accessRow() : accessRow({ roleActive: false })),
    });
    expect(await apiErrorOf(s.useCase.submit(actor(), INVOICE, KEY))).toMatchObject({
      code: "forbidden",
      status: 403,
    });
    expect(s.calls.at(-1)).toBe("access");
  });
});

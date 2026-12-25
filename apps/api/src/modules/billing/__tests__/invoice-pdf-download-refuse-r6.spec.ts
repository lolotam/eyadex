import type { Tx } from "@eyadex/db";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type {
  InvoicePdfDownloadState,
  PdfBundle,
  PdfCandidate,
  PdfReadyEvidence,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { InvoicePdfDecision } from "../use-cases/download-invoice-pdf/invoice-pdf-decision.ts";

// Guard 8: EVERY exit of InvoicePdfDecision.lock that follows a wait runs access.recheck first so denial wins.
const CLINIC = "0192eeee-0000-7000-8000-000000000010";
const USER = "0192eeee-0000-7000-8000-000000000020";
const MEMBER = "0192eeee-0000-7000-8000-000000000030";
const BRANCH = "0192eeee-0000-7000-8000-000000000040";
const PATIENT = "0192eeee-0000-7000-8000-000000000050";
const INVOICE = "0192eeee-0000-7000-8000-000000000060";
const JOB = "0192eeee-0000-7000-8000-000000000070";
const UPLOAD = "0192eeee-0000-7000-8000-000000000080";
const ARTIFACT = "0192eeee-0000-7000-8000-000000000090";

const actor: BillingActor = {
  clinicId: CLINIC,
  userId: USER,
  membershipId: MEMBER,
  permissions: ["view:invoices:clinic"],
  member: { all: true },
};

const fullEvidence: PdfReadyEvidence = {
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
};

const baseBundle: PdfBundle = {
  jobId: JOB,
  attempt: 1,
  fence: "1",
  uploadId: UPLOAD,
  artifactId: ARTIFACT,
  storageKey: `clinic/${CLINIC}/invoice-pdfs/${JOB}/${UPLOAD}`,
  cipherKeyVersion: 1,
  byteLength: 256,
  expiresAt: "2027-01-01T00:00:00.000000Z",
};

const baseCandidate: PdfCandidate = {
  clinicId: CLINIC,
  invoiceId: INVOICE,
  version: 1,
  revision: "test-v1:1:1:1",
  patientId: PATIENT,
  branchId: BRANCH,
  number: "SLMD-2026-000001",
  status: "issued",
  ...baseBundle,
};

const activeAccess = {
  membershipId: MEMBER,
  active: true,
  roleActive: true,
  clinicStatus: "active" as const,
  expiresAt: "2027-01-01T00:00:00.000Z",
  subscriptionActive: true,
  financeEnabled: true,
  permissions: ["view:invoices:clinic"],
  allBranches: true,
  branchIds: [],
};

interface ExitCase {
  readonly name: string;
  readonly expectedProvisional: string;
  readonly candidate?: PdfCandidate;
  readonly headNumber?: string;
  readonly headVersion?: number;
  readonly headStatus?: string;
  readonly patientLocked?: string | null;
  readonly headerLocked?: { clinic: string; branch: string } | null;
  readonly lockBundleResult?: boolean;
  readonly secondFacts?: PdfStateFacts;
  readonly secondBundle?: PdfBundle | null;
}

const exits: readonly ExitCase[] = [
  { name: "source gone (patient null)", expectedProvisional: "not_found", patientLocked: null },
  { name: "version changed", expectedProvisional: "version_conflict", headVersion: 2 },
  { name: "status changed", expectedProvisional: "version_conflict", headStatus: "void" },
  {
    name: "revision changed",
    expectedProvisional: "pdf_request_required",
    headerLocked: { clinic: "2", branch: "1" },
  },
  {
    name: "number changed",
    expectedProvisional: "pdf_render_failed",
    headNumber: "SLMD-2026-999999",
  },
  {
    name: "lockBundle returned false",
    expectedProvisional: "pdf_request_required",
    lockBundleResult: false,
  },
  {
    name: "second state read superseded (409)",
    expectedProvisional: "pdf_request_required",
    secondFacts: { live: null, terminal: { jobId: JOB, status: "superseded" }, evidence: null },
    secondBundle: null,
  },
  {
    name: "second state read corrupt evidence (503)",
    expectedProvisional: "pdf_render_failed",
    secondFacts: {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: { ...fullEvidence, writerStopped: false },
    },
    secondBundle: null,
  },
  {
    name: "unsafe invoice number (!NUMBER.test)",
    expectedProvisional: "pdf_render_failed",
    candidate: { ...baseCandidate, number: 'SLMD-2026-1"\r\nX' },
    headNumber: 'SLMD-2026-1"\r\nX',
  },
];

describe("InvoicePdfDecision.lock recheck before every provisional refusal (Guard 8)", () => {
  it.each(exits)("lets account_disabled beat $name ($expectedProvisional)", async (c) => {
    const candidate = c.candidate ?? baseCandidate;
    let accessCalls = 0;
    const access: InvoicePdfAccessReader = {
      read: vi.fn(async () => {
        accessCalls += 1;
        // Call 1 = pass 2 authorize (passes); call 2 = recheck inside refuse() (revoked!).
        return accessCalls === 1 ? activeAccess : { ...activeAccess, active: false };
      }),
    };
    let executeCall = 0;
    const tx = {
      execute: vi.fn(async () => {
        executeCall += 1;
        const isLockedHead = executeCall >= 2;
        return [
          {
            patient_id: PATIENT,
            branch_id: BRANCH,
            status: isLockedHead ? (c.headStatus ?? candidate.status) : candidate.status,
            version: isLockedHead ? (c.headVersion ?? candidate.version) : candidate.version,
            number: isLockedHead ? (c.headNumber ?? candidate.number) : candidate.number,
          },
        ];
      }),
    } as unknown as Tx;
    const decision = new InvoicePdfDecision({
      access,
      patients: {
        access: vi.fn(async () => ({ exists: true, own: true })),
      } as unknown as BillingPatientReader,
      patientRevision: {
        read: vi.fn(async () => "1"),
        lockShared: vi.fn(async () => (c.patientLocked === undefined ? "1" : c.patientLocked)),
      } as unknown as PdfPatientRevision,
      headerRevisions: {
        peek: vi.fn(async () => ({ clinic: "1", branch: "1" })),
        read: vi.fn(async () =>
          c.headerLocked === undefined ? { clinic: "1", branch: "1" } : c.headerLocked,
        ),
      },
      state: {
        read: vi.fn(),
        readBundle: vi.fn(async () => ({
          facts: c.secondFacts ?? {
            live: { jobId: JOB, status: "ready" },
            terminal: null,
            evidence: fullEvidence,
          },
          bundle: c.secondBundle === undefined ? baseBundle : c.secondBundle,
        })),
        lockBundle: vi.fn(async () => c.lockBundleResult ?? true),
        stillLive: vi.fn(async () => true),
      } as unknown as InvoicePdfDownloadState,
      clock: { now: () => new Date("2026-12-25T12:00:00.000Z") },
    });

    const caught = await decision.lock(tx, actor, candidate, "test-v1").catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("account_disabled");
    expect((caught as ApiError).status).toBe(401);
    expect(accessCalls).toBe(2);
  });
});

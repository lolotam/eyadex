import { Readable } from "node:stream";

import type { Database, Tx } from "@eyadex/db";
import { fieldCipherFromEnv } from "@eyadex/secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import { financeAuditExists, writeFinanceAudit } from "../../../shared/finance-audit.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
import { DOWNLOAD_OBJECT_BUDGET_MS } from "../domain/invoice-pdf-download.ts";
import type { BillingPatientReader } from "../ports/billing-patients.ts";
import type { InvoicePdfAccessReader } from "../ports/invoice-pdf-access.ts";
import type {
  InvoicePdfDownloadState,
  PdfBundle,
  PdfReadyEvidence,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";
import type { PdfHeaderRevisions, PdfPatientRevision } from "../ports/pdf-display-revisions.ts";
import { DownloadInvoicePdf } from "../use-cases/download-invoice-pdf/download-invoice-pdf.ts";
import { InvoicePdfReads } from "../use-cases/download-invoice-pdf/invoice-pdf-reads.ts";
import {
  buildSealedObject,
  makeKeyMaterial,
  makePdfBytes,
  makeRing,
  pdfObjectKey,
} from "./invoice-pdf-object-fixtures.ts";

vi.mock("../../../shared/finance-audit.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/finance-audit.ts")>();
  return {
    ...actual,
    writeFinanceAudit: vi.fn(actual.writeFinanceAudit),
    financeAuditExists: vi.fn(actual.financeAuditExists),
  };
});

const CLINIC = "0192dddd-0000-7000-8000-000000000010";
const USER = "0192dddd-0000-7000-8000-000000000020";
const MEMBER = "0192dddd-0000-7000-8000-000000000030";
const BRANCH = "0192dddd-0000-7000-8000-000000000040";
const PATIENT = "0192dddd-0000-7000-8000-000000000050";
const INVOICE = "0192dddd-0000-7000-8000-000000000060";
const JOB = "0192dddd-0000-7000-8000-000000000070";
const UPLOAD = "0192dddd-0000-7000-8000-000000000080";
const ARTIFACT = "0192dddd-0000-7000-8000-000000000090";
const AUDIT_ID = "0192dddd-0000-7000-8000-0000000000aa";
const NOW = new Date("2026-12-25T12:00:00.000Z");

const actor: BillingActor = {
  clinicId: CLINIC,
  userId: USER,
  membershipId: MEMBER,
  permissions: ["view:invoices:clinic"],
  member: { all: true },
};

const evidence: PdfReadyEvidence = {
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

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

function assertBothSlotsFree(reads: InvoicePdfReads) {
  const h1 = reads.acquire();
  const h2 = reads.acquire();
  expect(h1).not.toBeNull();
  expect(h2).not.toBeNull();
  expect(reads.acquire()).toBeNull();
  h1!.release();
  h2!.release();
}

async function makeHarness(options: {
  auditError?: Error;
  throwAfterCommit?: Error;
  neverEndingBody?: boolean;
}) {
  const material = makeKeyMaterial([1]);
  const { cipher } = makeRing(1, [1], material);
  const plain = makePdfBytes(256);
  const sealed = await buildSealedObject(cipher, CLINIC, JOB, UPLOAD, plain);
  const storageKey = pdfObjectKey(CLINIC, JOB, UPLOAD);
  const bundle: PdfBundle = {
    jobId: JOB,
    attempt: 1,
    fence: "1",
    uploadId: UPLOAD,
    artifactId: ARTIFACT,
    storageKey,
    cipherKeyVersion: 1,
    byteLength: plain.byteLength,
    expiresAt: "2027-01-01T00:00:00.000000Z",
  };
  const facts: PdfStateFacts = {
    live: { jobId: JOB, status: "ready" },
    terminal: null,
    evidence,
  };
  const rows: unknown[] = [];
  let txCount = 0;
  let destroyed = false;

  vi.mocked(writeFinanceAudit).mockImplementation(async (_tx, entry) => {
    if (options.auditError !== undefined) throw options.auditError;
    rows.push(entry);
  });

  const headRow = {
    patient_id: PATIENT,
    branch_id: BRANCH,
    status: "issued",
    version: 1,
    number: "SLMD-2026-000001",
  };
  const tx = {
    execute: vi.fn(async () => [headRow]),
  } as unknown as Tx;

  const db = {
    withTenant: vi.fn(async (_clinicId: string, fn: (t: Tx) => Promise<unknown>) => {
      txCount += 1;
      const result = await fn(tx);
      if (options.throwAfterCommit !== undefined && txCount === 2) {
        throw options.throwAfterCommit;
      }
      return result;
    }),
  } as unknown as Database;

  const access: InvoicePdfAccessReader = {
    read: vi.fn(async () => ({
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
    })),
  };
  const patients = {
    access: vi.fn(async () => ({ exists: true, own: true })),
  } as unknown as BillingPatientReader;
  // P1-7: include lockShared on patientRevision because pass 2 locks it.
  const patientRevision = {
    read: vi.fn(async () => "1"),
    lockShared: vi.fn(async () => "1"),
  } as unknown as PdfPatientRevision;
  const headerRevisions: PdfHeaderRevisions = {
    read: vi.fn(async () => ({ clinic: "1", branch: "1" })),
    peek: vi.fn(async () => ({ clinic: "1", branch: "1" })),
  };
  const state: InvoicePdfDownloadState = {
    read: vi.fn(async () => facts),
    readBundle: vi.fn(async () => ({ facts, bundle })),
    lockBundle: vi.fn(async () => true),
    stillLive: vi.fn(async () => true),
  };
  const reads = new InvoicePdfReads();
  const objects = {
    get: vi.fn(async () => {
      if (options.neverEndingBody) {
        const source = new Readable({
          read() {},
          destroy(err, cb) {
            destroyed = true;
            cb(err);
          },
        });
        return { source, storedLength: sealed.storedLength };
      }
      return { source: Readable.from([sealed.ciphertext]), storedLength: sealed.storedLength };
    }),
  };
  const download = new DownloadInvoicePdf({
    db,
    access,
    patients,
    patientRevision,
    headerRevisions,
    state,
    runtime: { rendererRevision: "test-v1", objects },
    clock: { now: () => NOW },
    ids: { newId: () => AUDIT_ID },
    cipher: fieldCipherFromEnv({
      MEDICAL_KEY_VERSION: "1",
      MEDICAL_MASTER_KEY_V1: material[1]!,
    }),
    reads,
  });

  return { download, rows, reads, objects, state, isDestroyed: () => destroyed };
}

describe("DownloadInvoicePdf audit failure and lost ack (B11 / P1-7)", () => {
  it("returns sanitized 500 unknown with zero rows and both slots free on failing audit insert", async () => {
    const h = await makeHarness({ auditError: new Error("audit_insert_failed") });
    const caught = await h.download
      .open(actor, INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("unknown");
    expect((caught as ApiError).status).toBe(500);
    expect((caught as ApiError).details).toBeUndefined();
    expect(h.rows).toEqual([]);
    expect(financeAuditExists).not.toHaveBeenCalled();
    assertBothSlotsFree(h.reads);
  });

  it("reconciles lost commit acknowledgement once via financeAuditExists and still throws 500 unknown", async () => {
    vi.mocked(financeAuditExists).mockResolvedValueOnce(true);
    const h = await makeHarness({ throwAfterCommit: new Error("connection_lost_on_commit") });
    const caught = await h.download
      .open(actor, INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ code: "unknown", status: 500 });
    expect((caught as ApiError).details).toBeUndefined();
    expect(financeAuditExists).toHaveBeenCalledTimes(1);
    expect(financeAuditExists).toHaveBeenCalledWith(expect.anything(), CLINIC, AUDIT_ID);
    expect(writeFinanceAudit).toHaveBeenCalledTimes(1);
    expect(h.rows).toHaveLength(1);
    assertBothSlotsFree(h.reads);
  });

  it("still throws sanitized 500 unknown when financeAuditExists itself fails", async () => {
    vi.mocked(financeAuditExists).mockRejectedValueOnce(new Error("reconcile_failed"));
    const h = await makeHarness({ throwAfterCommit: new Error("connection_lost_on_commit") });
    const caught = await h.download
      .open(actor, INVOICE, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({ code: "unknown", status: 500 });
    expect((caught as ApiError).details).toBeUndefined();
    expect(financeAuditExists).toHaveBeenCalledTimes(1);
    expect(financeAuditExists).toHaveBeenCalledWith(expect.anything(), CLINIC, AUDIT_ID);
    assertBothSlotsFree(h.reads);
  });
});

describe("DownloadInvoicePdf object budget deadline (B12 / P2-2)", () => {
  it("aborts a never-ending body at DOWNLOAD_OBJECT_BUDGET_MS, destroys it, frees both slots, and rereads once", async () => {
    vi.useFakeTimers();
    const h = await makeHarness({ neverEndingBody: true });
    let settled = false;
    const promise = h.download.open(actor, INVOICE, new AbortController().signal).then(
      () => {
        settled = true;
        return "ok";
      },
      (err: unknown) => {
        settled = true;
        return err;
      },
    );

    await vi.advanceTimersByTimeAsync(DOWNLOAD_OBJECT_BUDGET_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result).toBeInstanceOf(ApiError);
    expect((result as ApiError).code).toBe("pdf_render_failed");
    expect((result as ApiError).details).toBeUndefined();
    expect(h.isDestroyed()).toBe(true);
    expect(h.rows).toEqual([]);
    expect(h.objects.get).toHaveBeenCalledTimes(1);
    expect(h.state.readBundle).toHaveBeenCalledTimes(2);
    assertBothSlotsFree(h.reads);
  });
});

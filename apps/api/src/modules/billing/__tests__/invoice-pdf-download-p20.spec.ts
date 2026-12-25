import { Readable } from "node:stream";

import type { Database, Tx } from "@eyadex/db";
import { fieldCipherFromEnv } from "@eyadex/secrets";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../shared/errors.ts";
import type { BillingActor } from "../domain/billing-actor.ts";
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
  withIsolatedTmpDir,
} from "./invoice-pdf-object-fixtures.ts";

// P2-17 / P20: pre-aborted signal (zero GET), abort during >64 KiB verification with no spool left, both slots free.
const CLINIC = "0192eeee-0000-7000-8000-000000000010";
const USER = "0192eeee-0000-7000-8000-000000000020";
const MEMBER = "0192eeee-0000-7000-8000-000000000030";
const BRANCH = "0192eeee-0000-7000-8000-000000000040";
const PATIENT = "0192eeee-0000-7000-8000-000000000050";
const INVOICE = "0192eeee-0000-7000-8000-000000000060";
const JOB = "0192eeee-0000-7000-8000-000000000070";
const UPLOAD = "0192eeee-0000-7000-8000-000000000080";
const ARTIFACT = "0192eeee-0000-7000-8000-000000000090";
const AUDIT_ID = "0192eeee-0000-7000-8000-0000000000aa";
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

function assertBothSlotsFree(reads: InvoicePdfReads) {
  const h1 = reads.acquire();
  const h2 = reads.acquire();
  expect(h1).not.toBeNull();
  expect(h2).not.toBeNull();
  expect(reads.acquire()).toBeNull();
  h1!.release();
  h2!.release();
}

async function makeDownload(options: {
  plainSize: number;
  abortOnFirstOpenBytes?: AbortController;
}) {
  const material = makeKeyMaterial([1]);
  const { cipher } = makeRing(1, [1], material);
  const plain = makePdfBytes(options.plainSize);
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
  const tx = {
    execute: vi.fn(async () => [
      {
        patient_id: PATIENT,
        branch_id: BRANCH,
        status: "issued",
        version: 1,
        number: "SLMD-2026-000001",
      },
    ]),
  } as unknown as Tx;
  const db = {
    withTenant: vi.fn(async (_c: string, fn: (t: Tx) => Promise<unknown>) => fn(tx)),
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
  const realCipher = fieldCipherFromEnv({
    MEDICAL_KEY_VERSION: "1",
    MEDICAL_MASTER_KEY_V1: material[1]!,
  });
  let abortedOnce = false;
  const cipherSpy = {
    openBytes: (...args: Parameters<typeof realCipher.openBytes>) => {
      if (options.abortOnFirstOpenBytes && !abortedOnce) {
        abortedOnce = true;
        options.abortOnFirstOpenBytes.abort();
      }
      return realCipher.openBytes(...args);
    },
  };
  const objects = {
    get: vi.fn(async () => ({
      source: Readable.from([sealed.ciphertext]),
      storedLength: sealed.storedLength,
    })),
  };
  const reads = new InvoicePdfReads();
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
    cipher: cipherSpy,
    reads,
  });
  return { download, objects, reads };
}

describe("DownloadInvoicePdf abort and spool cleanup (P20 / P2-17)", () => {
  it("refuses an already-aborted signal with zero objects.get and both slots free", async () => {
    const h = await makeDownload({ plainSize: 256 });
    const controller = new AbortController();
    controller.abort();
    const caught = await h.download
      .open(actor, INVOICE, controller.signal)
      .catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(ApiError);
    expect(h.objects.get).not.toHaveBeenCalled();
    assertBothSlotsFree(h.reads);
  });

  it("aborts during >64 KiB verification, leaves zero spools in TMPDIR, and frees both slots", async () => {
    await withIsolatedTmpDir(async (_dir, listSpools) => {
      const controller = new AbortController();
      const h = await makeDownload({ plainSize: 80_000, abortOnFirstOpenBytes: controller });
      const caught = await h.download
        .open(actor, INVOICE, controller.signal)
        .catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(ApiError);
      expect(await listSpools()).toEqual([]);
      assertBothSlotsFree(h.reads);
    });
  });
});

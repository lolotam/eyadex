import { Readable } from "node:stream";

import type { Database, Tx } from "@eyadex/db";
import type { IdGenerator } from "@eyadex/ids";
import { fieldCipherFromEnv } from "@eyadex/secrets";
import { expect, vi } from "vitest";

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
} from "./invoice-pdf-object-fixtures.ts";

export const R6_CLINIC = "0192ffff-0000-7000-8000-000000000010";
const USER = "0192ffff-0000-7000-8000-000000000020";
const MEMBER = "0192ffff-0000-7000-8000-000000000030";
const BRANCH = "0192ffff-0000-7000-8000-000000000040";
const PATIENT = "0192ffff-0000-7000-8000-000000000050";
export const R6_INVOICE = "0192ffff-0000-7000-8000-000000000060";
const JOB = "0192ffff-0000-7000-8000-000000000070";
const UPLOAD = "0192ffff-0000-7000-8000-000000000080";
const ARTIFACT = "0192ffff-0000-7000-8000-000000000090";
const AUDIT_ID = "0192ffff-0000-7000-8000-0000000000aa";
const NOW = new Date("2026-12-25T12:00:00.000Z");

export const r6Actor: BillingActor = {
  clinicId: R6_CLINIC,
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

export function assertBothSlotsFree(reads: InvoicePdfReads) {
  const h1 = reads.acquire();
  const h2 = reads.acquire();
  expect(h1).not.toBeNull();
  expect(h2).not.toBeNull();
  expect(reads.acquire()).toBeNull();
  h1!.release();
  h2!.release();
}

export async function setupR6(
  options: {
    secondHeadNumber?: string;
    stillLive?: () => Promise<boolean>;
    afterPass2Commit?: () => void;
    ids?: IdGenerator;
    objectsGet?: (
      key: string,
      signal: AbortSignal,
    ) => Promise<{ source: Readable; storedLength: number }>;
  } = {},
) {
  const material = makeKeyMaterial([1]);
  const { cipher } = makeRing(1, [1], material);
  const plain = makePdfBytes(256);
  const sealed = await buildSealedObject(cipher, R6_CLINIC, JOB, UPLOAD, plain);
  const storageKey = pdfObjectKey(R6_CLINIC, JOB, UPLOAD);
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
  const facts: PdfStateFacts = { live: { jobId: JOB, status: "ready" }, terminal: null, evidence };
  let txCount = 0;
  let headCall = 0;
  const tx = {
    execute: vi.fn(async () => {
      headCall += 1;
      const number =
        txCount === 2 && headCall >= 3 && options.secondHeadNumber !== undefined
          ? options.secondHeadNumber
          : "SLMD-2026-000001";
      return [{ patient_id: PATIENT, branch_id: BRANCH, status: "issued", version: 1, number }];
    }),
  } as unknown as Tx;
  const db = {
    withTenant: vi.fn(async (_c: string, fn: (t: Tx) => Promise<unknown>) => {
      txCount += 1;
      const n = txCount;
      const res = await fn(tx);
      if (n === 2) options.afterPass2Commit?.();
      return res;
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
    stillLive: vi.fn(options.stillLive ?? (async () => true)),
  };
  const objects = {
    get: vi.fn(
      options.objectsGet ??
        (async () => ({
          source: Readable.from([sealed.ciphertext]),
          storedLength: sealed.storedLength,
        })),
    ),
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
    ids: options.ids ?? { newId: () => AUDIT_ID },
    cipher: fieldCipherFromEnv({ MEDICAL_KEY_VERSION: "1", MEDICAL_MASTER_KEY_V1: material[1]! }),
    reads,
  });
  return { download, db, state, reads, objects, plain, sealed };
}

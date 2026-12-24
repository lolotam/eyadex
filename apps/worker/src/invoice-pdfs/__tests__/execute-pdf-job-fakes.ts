import { randomBytes, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { FieldCipher } from "@eyadex/secrets";

import { PDF_ARTIFACT_MAX_PLAIN_BYTES, pdfStorageKey } from "../domain/pdf-artifact.ts";
import type { PdfFailureCode } from "../domain/pdf-job-failure.ts";
import type {
  PdfArtifactLedger,
  PdfPublishAnswer,
  PdfUploadAllocationAnswer,
} from "../ports/pdf-artifact-ledger.ts";
import type { PdfBlobStore } from "../ports/pdf-blob-store.ts";
import type {
  PdfClinicEligibility,
  PdfClinicEligibilityAnswer,
} from "../ports/pdf-clinic-eligibility.ts";
import type { LeasedPdfJob, PdfFenceAnswer, PdfJobStore } from "../ports/pdf-job-store.ts";
import type { PdfLogoSource } from "../ports/pdf-logo-source.ts";
import type { PdfModelRenderer } from "../ports/pdf-model-renderer.ts";
import type {
  PdfRenderInputs,
  PdfRenderInputsAnswer,
  PdfRenderSnapshot,
} from "../ports/pdf-render-inputs.ts";
import type { PdfJobExecutionDeps } from "../execute-pdf-job.ts";

export const RENDERER_REV = "typst";
export const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

export function makeJob(overrides: Partial<LeasedPdfJob> = {}): LeasedPdfJob {
  const now = Date.now();
  return {
    clinicId: randomUUID(),
    jobId: randomUUID(),
    invoiceId: randomUUID(),
    invoiceVersion: 1,
    renderRevision: `${RENDERER_REV}:1:1:1`,
    attempt: 1,
    fence: 1n,
    leaseToken: randomUUID(),
    leaseUntil: new Date(now + 60_000),
    deadlineAt: new Date(now + 60_000),
    deadlineRemainingMs: 60_000,
    ...overrides,
  };
}

export function makeSnapshot(job: LeasedPdfJob, logoKey: string | null = null): PdfRenderSnapshot {
  return {
    invoice: {
      id: job.invoiceId,
      number: "SYN-1",
      status: "issued",
      source: "manual",
      sourceId: null,
      branchId: randomUUID(),
      branchNameAr: "فرع تجريبي",
      branchNameEn: "synthetic branch",
      patientId: randomUUID(),
      issuedAt: "2026-01-02T03:04:05.678Z",
      currency: "KWD",
      currencyExponent: 3,
      subtotalMinor: "1000",
      discountMinor: "0",
      taxRateBp: 0,
      taxMinor: "0",
      totalMinor: "1000",
      invoiceDiscount: null,
      lines: [
        {
          position: 0,
          kind: "service",
          serviceId: randomUUID(),
          providerId: null,
          descriptionAr: "خدمة",
          descriptionEn: "service",
          quantity: 1,
          unitPriceMinor: "1000",
          discount: null,
          lineTotalMinor: "1000",
        },
      ],
      voidReason: null,
      voidedAt: null,
      version: job.invoiceVersion,
    },
    header: {
      clinicAr: "عيادة",
      clinicEn: "clinic",
      timezone: "Asia/Kuwait",
      address: null,
      phone: null,
      commercialRegNo: null,
    },
    patientName: "SYNTHETIC PATIENT",
    logoKey,
  };
}

export interface ExecutionHarness {
  readonly deps: PdfJobExecutionDeps;
  readonly calls: string[];
  readonly failures: PdfFailureCode[];
  readonly cipher: FieldCipher;
  readonly uploadId: string;
  readonly renderer: PdfModelRenderer;
  setNow(ms: number): void;
  setEligibility(answer: PdfClinicEligibilityAnswer): void;
  setInputs(answer: PdfRenderInputsAnswer): void;
  setAllocation(answer: PdfUploadAllocationAnswer): void;
  setPublish(answer: PdfPublishAnswer): void;
  setHeartbeat(fn: PdfJobStore["heartbeat"]): void;
  setRecordFailure(fn: PdfJobStore["recordFailure"]): void;
  setSupersede(fn: PdfJobStore["supersede"]): void;
  setEvidence(kind: "uploaded" | "unsent" | "unknown", fn: () => Promise<PdfFenceAnswer>): void;
  setPut(fn: PdfBlobStore["put"]): void;
  setRender(fn: PdfModelRenderer["render"]): void;
  setLogo(fn: PdfLogoSource["get"]): void;
  storedPut(): { key: string; bytes: Buffer; storedLength: number } | undefined;
}

export function createExecutionHarness(job: LeasedPdfJob): ExecutionHarness {
  const calls: string[] = [];
  const failures: PdfFailureCode[] = [];
  const uploadId = randomUUID();
  const cipher = new FieldCipher(new Map([[1, randomBytes(32)]]), 1);
  let clock = 1_000;
  let stored: { key: string; bytes: Buffer; storedLength: number } | undefined;
  let eligibilityAnswer: PdfClinicEligibilityAnswer = "eligible";
  let inputsAnswer: PdfRenderInputsAnswer = { kind: "ready", snapshot: makeSnapshot(job) };
  let allocationAnswer: PdfUploadAllocationAnswer = {
    kind: "applied",
    uploadId,
    state: "allocated",
    storageKey: pdfStorageKey(job.clinicId, job.jobId, uploadId),
    uploadDeadlineAt: new Date(Date.now() + 60_000),
    uploadRemainingMs: 60_000,
  };
  let publishAnswer: PdfPublishAnswer = { kind: "applied" };
  let heartbeatImpl: PdfJobStore["heartbeat"] = async () => ({ kind: "applied" });
  let recordFailureImpl: PdfJobStore["recordFailure"] = async (_f, code) => {
    failures.push(code);
    return { kind: "applied" };
  };
  let supersedeImpl: PdfJobStore["supersede"] = async () => ({ kind: "applied" });
  const evidenceImpl: Record<"uploaded" | "unsent" | "unknown", () => Promise<PdfFenceAnswer>> = {
    uploaded: async () => ({ kind: "applied" }),
    unsent: async () => ({ kind: "applied" }),
    unknown: async () => ({ kind: "applied" }),
  };
  let putImpl: PdfBlobStore["put"] = async (key, file) => {
    const chunks: Buffer[] = [];
    const stream: Readable = file.ciphertext();
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    stored = { key, bytes: Buffer.concat(chunks), storedLength: file.storedLength };
  };
  let renderImpl: PdfModelRenderer["render"] = async (_model, prepareLogo) => {
    const logo = await prepareLogo?.();
    await logo?.dispose();
    return new Uint8Array(Buffer.from("%PDF-1.7 synthetic"));
  };
  let logoImpl: PdfLogoSource["get"] = async () => PNG_BYTES;

  const store: Pick<PdfJobStore, "heartbeat" | "recordFailure" | "supersede"> = {
    heartbeat: (f) => {
      calls.push("heartbeat");
      return heartbeatImpl(f);
    },
    recordFailure: (f, code) => {
      calls.push(`recordFailure:${code}`);
      return recordFailureImpl(f, code);
    },
    supersede: (f) => {
      calls.push("supersede");
      return supersedeImpl(f);
    },
  };
  const ledger: PdfArtifactLedger = {
    allocateUpload: async () => {
      calls.push("allocateUpload");
      return allocationAnswer;
    },
    markUploaded: async () => {
      calls.push("markUploaded");
      return evidenceImpl.uploaded();
    },
    markUnsent: async () => {
      calls.push("markUnsent");
      return evidenceImpl.unsent();
    },
    markUnknown: async () => {
      calls.push("markUnknown");
      return evidenceImpl.unknown();
    },
    publish: async () => {
      calls.push("publish");
      return publishAnswer;
    },
  };
  const eligibility: PdfClinicEligibility = {
    eligible: async () => {
      calls.push("eligibility");
      return eligibilityAnswer;
    },
  };
  const inputs: PdfRenderInputs = {
    read: async () => {
      calls.push("inputs");
      return inputsAnswer;
    },
  };
  const logos: PdfLogoSource = {
    get: (c, k, s, t) => {
      calls.push("logo");
      return logoImpl(c, k, s, t);
    },
  };
  const blobs: PdfBlobStore = {
    put: (k, f, s) => {
      calls.push("put");
      return putImpl(k, f, s);
    },
    delete: async () => {},
    exists: async () => false,
  };
  const renderer: PdfModelRenderer = {
    retired: false,
    render: (model, prepareLogo) => {
      calls.push("render");
      return renderImpl(model, prepareLogo);
    },
  };

  return {
    deps: {
      store,
      ledger,
      eligibility,
      inputs,
      rendererRevision: RENDERER_REV,
      logos,
      blobs,
      cipher,
      now: () => clock,
      heartbeatMs: 10_000,
    },
    calls,
    failures,
    cipher,
    uploadId,
    renderer,
    setNow: (ms) => {
      clock = ms;
    },
    setEligibility: (answer) => {
      eligibilityAnswer = answer;
    },
    setInputs: (answer) => {
      inputsAnswer = answer;
    },
    setAllocation: (answer) => {
      allocationAnswer = answer;
    },
    setPublish: (answer) => {
      publishAnswer = answer;
    },
    setHeartbeat: (fn) => {
      heartbeatImpl = fn;
    },
    setRecordFailure: (fn) => {
      recordFailureImpl = fn;
    },
    setSupersede: (fn) => {
      supersedeImpl = fn;
    },
    setEvidence: (kind, fn) => {
      evidenceImpl[kind] = fn;
    },
    setPut: (fn) => {
      putImpl = fn;
    },
    setRender: (fn) => {
      renderImpl = fn;
    },
    setLogo: (fn) => {
      logoImpl = fn;
    },
    storedPut: () => stored,
  };
}

export const OVERSIZE_BYTES = new Uint8Array(PDF_ARTIFACT_MAX_PLAIN_BYTES + 1);

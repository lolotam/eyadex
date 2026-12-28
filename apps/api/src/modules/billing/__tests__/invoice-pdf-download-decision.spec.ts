import { describe, expect, it } from "vitest";

import {
  DOWNLOAD_OBJECT_BUDGET_MS,
  classifyDownloadFirstPass,
  matchesCandidate,
} from "../domain/invoice-pdf-download.ts";
import type {
  PdfBundle,
  PdfCandidate,
  PdfReadyEvidence,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";

const CLINIC = "0192cccc-0000-7000-8000-000000000010";
const INVOICE = "0192cccc-0000-7000-8000-000000000020";
const PATIENT = "0192cccc-0000-7000-8000-000000000030";
const BRANCH = "0192cccc-0000-7000-8000-000000000040";
const JOB = "0192cccc-0000-7000-8000-000000000050";
const UPLOAD = "0192cccc-0000-7000-8000-000000000060";
const ARTIFACT = "0192cccc-0000-7000-8000-000000000070";

const fullEvidence = (overrides: Partial<PdfReadyEvidence> = {}): PdfReadyEvidence => ({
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
  ...overrides,
});

const meta = {
  clinicId: CLINIC,
  invoiceId: INVOICE,
  version: 2,
  revision: "test-v1:1:1:1",
  patientId: PATIENT,
  branchId: BRANCH,
  number: "SLMD-2026-000001",
  status: "issued",
};

const bundle = (overrides: Partial<PdfBundle> = {}): PdfBundle => ({
  jobId: JOB,
  attempt: 1,
  fence: "1",
  uploadId: UPLOAD,
  artifactId: ARTIFACT,
  storageKey: `clinic/${CLINIC}/invoice-pdfs/${JOB}/${UPLOAD}`,
  cipherKeyVersion: 1,
  byteLength: 1024,
  expiresAt: "2027-01-01T00:00:00.123456Z",
  ...overrides,
});

const candidate = (overrides: Partial<PdfCandidate> = {}): PdfCandidate => ({
  ...meta,
  ...bundle(),
  ...overrides,
});

describe("classifyDownloadFirstPass (P13 HTTP / §4 / B12)", () => {
  it("exports the 5,000 ms object read budget constant", () => {
    expect(DOWNLOAD_OBJECT_BUDGET_MS).toBe(5_000);
  });
  it.each(["queued", "running", "retry_wait"] as const)("maps live %s to pdf_pending", (status) => {
    const facts: PdfStateFacts = { live: { jobId: JOB, status }, terminal: null, evidence: null };
    expect(classifyDownloadFirstPass(facts, null, meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_pending",
    });
  });

  it("retains the exact candidate for live ready with all 11 flags and matching bundle", () => {
    const facts: PdfStateFacts = {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: fullEvidence(),
    };
    const b = bundle();
    expect(classifyDownloadFirstPass(facts, b, meta)).toStrictEqual({
      kind: "ready",
      candidate: { ...meta, ...b },
    });
  });

  it("refuses live ready with missing evidence or missing bundle as pdf_render_failed", () => {
    const missingBundle: PdfStateFacts = {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: fullEvidence(),
    };
    expect(classifyDownloadFirstPass(missingBundle, null, meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });

    const badEvidence: PdfStateFacts = {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: fullEvidence({ writerStopped: false }),
    };
    expect(classifyDownloadFirstPass(badEvidence, bundle(), meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });

    const expiredEvidence: PdfStateFacts = {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: fullEvidence({ expiryFuture: false }),
    };
    expect(classifyDownloadFirstPass(expiredEvidence, bundle(), meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });

    const nullEvidence: PdfStateFacts = {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: null,
    };
    expect(classifyDownloadFirstPass(nullEvidence, bundle(), meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });

    const evidenceOnPending: PdfStateFacts = {
      live: { jobId: JOB, status: "queued" },
      terminal: null,
      evidence: fullEvidence(),
    };
    expect(classifyDownloadFirstPass(evidenceOnPending, null, meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });
  });

  it("refuses live ready when bundle jobId differs from selected live jobId", () => {
    const facts: PdfStateFacts = {
      live: { jobId: JOB, status: "ready" },
      terminal: null,
      evidence: fullEvidence(),
    };
    const mismatched = bundle({ jobId: "0192cccc-0000-7000-8000-000000000099" });
    expect(classifyDownloadFirstPass(facts, mismatched, meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });
  });

  it.each([
    ["missing", null],
    ["superseded", "superseded"],
    ["expired", "expired"],
    ["past-deadline ready", "ready"],
    ["cancelled", "cancelled"],
  ] as const)("maps %s terminal state to pdf_request_required", (_label, terminalStatus) => {
    const facts: PdfStateFacts = {
      live: null,
      terminal: terminalStatus === null ? null : { jobId: JOB, status: terminalStatus },
      evidence: null,
    };
    expect(classifyDownloadFirstPass(facts, null, meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_request_required",
    });
  });

  it("maps terminal failed without live work to pdf_render_failed", () => {
    const facts: PdfStateFacts = {
      live: null,
      terminal: { jobId: JOB, status: "failed" },
      evidence: null,
    };
    expect(classifyDownloadFirstPass(facts, null, meta)).toStrictEqual({
      kind: "refuse",
      code: "pdf_render_failed",
    });
  });
});

describe("matchesCandidate (P19 / §6)", () => {
  it("returns true only when all candidate fields match exactly", () => {
    const c = candidate();
    expect(
      matchesCandidate(c, {
        version: c.version,
        status: c.status,
        revision: c.revision,
        patientId: c.patientId,
        branchId: c.branchId,
        number: c.number,
        bundle: bundle(),
      }),
    ).toBe(true);
  });

  it.each([
    ["bundle is null", { bundle: null }],
    ["version changed", { version: 3 }],
    ["status changed", { status: "void" }],
    ["revision changed", { revision: "test-v1:1:1:2" }],
    ["patientId changed", { patientId: "0192cccc-0000-7000-8000-000000000091" }],
    ["branchId changed", { branchId: "0192cccc-0000-7000-8000-000000000092" }],
    ["number changed", { number: "SLMD-2026-000002" }],
    ["jobId changed", { bundle: bundle({ jobId: "0192cccc-0000-7000-8000-000000000093" }) }],
    ["attempt changed", { bundle: bundle({ attempt: 2 }) }],
    ["fence changed", { bundle: bundle({ fence: "2" }) }],
    ["uploadId changed", { bundle: bundle({ uploadId: "0192cccc-0000-7000-8000-000000000094" }) }],
    [
      "artifactId changed",
      { bundle: bundle({ artifactId: "0192cccc-0000-7000-8000-000000000095" }) },
    ],
    ["storageKey changed", { bundle: bundle({ storageKey: "clinic/other/key" }) }],
    ["cipherKeyVersion changed", { bundle: bundle({ cipherKeyVersion: 2 }) }],
    ["byteLength changed", { bundle: bundle({ byteLength: 2048 }) }],
    ["expiresAt changed", { bundle: bundle({ expiresAt: "2027-01-01T00:00:00.123457Z" }) }],
  ] as const)("returns false when %s", (_label, patch) => {
    const c = candidate();
    expect(
      matchesCandidate(c, {
        version: c.version,
        status: c.status,
        revision: c.revision,
        patientId: c.patientId,
        branchId: c.branchId,
        number: c.number,
        bundle: bundle(),
        ...patch,
      }),
    ).toBe(false);
  });
});

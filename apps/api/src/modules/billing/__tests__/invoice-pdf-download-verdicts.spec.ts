import { describe, expect, it } from "vitest";

import {
  classifyFailureReread,
  judgePdfBundle,
  type LockedPdfCandidate,
  type PdfSecondLook,
} from "../domain/invoice-pdf-download.ts";
import type {
  PdfBundle,
  PdfCandidate,
  PdfReadyEvidence,
  PdfStateFacts,
} from "../ports/invoice-pdf-state.ts";

const CLINIC = "0192dddd-0000-7000-8000-000000000001";
const INVOICE = "0192dddd-0000-7000-8000-000000000002";
const PATIENT = "0192dddd-0000-7000-8000-000000000003";
const BRANCH = "0192dddd-0000-7000-8000-000000000004";
const JOB = "0192dddd-0000-7000-8000-000000000005";
const OTHER_JOB = "0192dddd-0000-7000-8000-000000000006";
const UPLOAD = "0192dddd-0000-7000-8000-000000000007";
const ARTIFACT = "0192dddd-0000-7000-8000-000000000008";

// The eleven flags by name, as the port lists them (ADR-0044 §7).
const FLAGS = [
  "artifactReady",
  "uploadPublished",
  "attemptMatches",
  "fenceMatches",
  "writerStopped",
  "keyDeterministic",
  "keyVersionPositive",
  "byteLengthInRange",
  "expiryMirrored",
  "expiryFuture",
  "jobQuiescent",
] as const;

const bundleOf = (jobId = JOB): PdfBundle => ({
  jobId,
  attempt: 1,
  fence: "1",
  uploadId: UPLOAD,
  artifactId: ARTIFACT,
  storageKey: `clinic/${CLINIC}/invoice-pdfs/${jobId}/${UPLOAD}`,
  cipherKeyVersion: 1,
  byteLength: 1024,
  expiresAt: "2027-01-01T00:00:00.123456Z",
});

const owner = {
  patientId: PATIENT,
  branchId: BRANCH,
  number: "SLMD-2026-000001",
  status: "issued",
  version: 2,
};

const candidate: PdfCandidate = {
  clinicId: CLINIC,
  invoiceId: INVOICE,
  revision: "test-v1:1:1:1",
  ...owner,
  ...bundleOf(),
};

/** A live `ready` job with every flag true but `broken`, if any. */
const readyFacts = (broken?: (typeof FLAGS)[number], jobId = JOB): PdfStateFacts => ({
  live: { jobId, status: "ready" },
  terminal: null,
  evidence: {
    artifactReady: broken !== "artifactReady",
    uploadPublished: broken !== "uploadPublished",
    attemptMatches: broken !== "attemptMatches",
    fenceMatches: broken !== "fenceMatches",
    writerStopped: broken !== "writerStopped",
    keyDeterministic: broken !== "keyDeterministic",
    keyVersionPositive: broken !== "keyVersionPositive",
    byteLengthInRange: broken !== "byteLengthInRange",
    expiryMirrored: broken !== "expiryMirrored",
    expiryFuture: broken !== "expiryFuture",
    jobQuiescent: broken !== "jobQuiescent",
  },
});
const noJob: PdfStateFacts = { live: null, terminal: null, evidence: null };
const expired: PdfStateFacts = {
  live: null,
  terminal: { jobId: JOB, status: "expired" },
  evidence: null,
};

const lockedOf = (
  bundle: PdfBundle | null,
  overrides: Partial<LockedPdfCandidate> = {},
): LockedPdfCandidate => ({ ...owner, revision: candidate.revision, bundle, ...overrides });

const lookOf = (
  facts: PdfStateFacts,
  bundle: PdfBundle | null,
  target: Partial<typeof owner> = {},
  revision = candidate.revision,
): PdfSecondLook => ({
  target: { ...owner, ...target },
  generation: { clinicId: CLINIC, invoiceId: INVOICE, version: owner.version, revision },
  facts,
  bundle,
});

describe("judgePdfBundle, the second read of the locked pass (§6 step 4)", () => {
  it("matches only the identical state", () => {
    expect(judgePdfBundle(candidate, lockedOf(bundleOf()), readyFacts(), bundleOf())).toBe("match");
  });

  it("answers 409 when nothing proves the bundle: no job, or a job that ended", () => {
    expect(judgePdfBundle(candidate, lockedOf(null), noJob, null)).toBe("pdf_request_required");
    expect(judgePdfBundle(candidate, lockedOf(null), expired, null)).toBe("pdf_request_required");
  });

  it.each(FLAGS)("answers 503, not 409, for the same job with %s broken", (flag) => {
    expect(judgePdfBundle(candidate, lockedOf(null), readyFacts(flag), null)).toBe(
      "pdf_render_failed",
    );
  });

  it.each(FLAGS)(
    "classifies the state itself: a bundle claimed for the same job with %s broken is 503",
    (flag) => {
      expect(judgePdfBundle(candidate, lockedOf(bundleOf()), readyFacts(flag), bundleOf())).toBe(
        "pdf_render_failed",
      );
    },
  );

  it("classifies the state itself: a bundle claimed for a job that ended, or for another live job, is 409", () => {
    expect(judgePdfBundle(candidate, lockedOf(bundleOf()), expired, bundleOf())).toBe(
      "pdf_request_required",
    );
    expect(
      judgePdfBundle(candidate, lockedOf(bundleOf()), readyFacts(undefined, OTHER_JOB), bundleOf()),
    ).toBe("pdf_request_required");
    expect(
      judgePdfBundle(
        candidate,
        lockedOf(bundleOf(OTHER_JOB)),
        readyFacts(undefined, OTHER_JOB),
        bundleOf(OTHER_JOB),
      ),
    ).toBe("pdf_request_required");
  });

  it.each([
    ["version", { version: 3 }],
    ["status", { status: "voided" }],
    ["revision", { revision: "test-v1:2:1:1" }],
    ["patientId", { patientId: OTHER_JOB }],
    ["branchId", { branchId: OTHER_JOB }],
    ["number", { number: "SLMD-2026-000002" }],
  ] as const)("answers 503 when only the locked %s differs", (_field, change) => {
    expect(judgePdfBundle(candidate, lockedOf(bundleOf(), change), readyFacts(), bundleOf())).toBe(
      "pdf_render_failed",
    );
  });
});

describe("classifyFailureReread, the one reread after an object failure (§2, §6)", () => {
  it("answers 503 when nothing moved", () => {
    expect(classifyFailureReread(candidate, lookOf(readyFacts(), bundleOf()))).toBe(
      "pdf_render_failed",
    );
  });

  it("answers 412 before anything else when the version or the status differs", () => {
    expect(classifyFailureReread(candidate, lookOf(noJob, null, { version: 3 }))).toBe(
      "version_conflict",
    );
    expect(classifyFailureReread(candidate, lookOf(noJob, null, { status: "paid" }))).toBe(
      "version_conflict",
    );
  });

  it("answers 409 for a changed display revision, a job that ended, or a bundle that is gone", () => {
    expect(
      classifyFailureReread(candidate, lookOf(readyFacts(), bundleOf(), {}, "test-v1:9:1:1")),
    ).toBe("pdf_request_required");
    expect(classifyFailureReread(candidate, lookOf(expired, null))).toBe("pdf_request_required");
    expect(classifyFailureReread(candidate, lookOf(noJob, null))).toBe("pdf_request_required");
  });

  it("answers 404 when the invoice now belongs to another patient or branch, like the locked pass", () => {
    expect(
      classifyFailureReread(candidate, lookOf(readyFacts(), bundleOf(), { patientId: OTHER_JOB })),
    ).toBe("not_found");
    expect(
      classifyFailureReread(candidate, lookOf(readyFacts(), bundleOf(), { branchId: OTHER_JOB })),
    ).toBe("not_found");
  });

  it("lets the changed owner win over 412, 409 and 503", () => {
    expect(
      classifyFailureReread(candidate, lookOf(noJob, null, { branchId: OTHER_JOB, version: 3 })),
    ).toBe("not_found");
    expect(
      classifyFailureReread(
        candidate,
        lookOf(expired, null, { patientId: OTHER_JOB }, "test-v1:9:1:1"),
      ),
    ).toBe("not_found");
  });

  it("answers 503 for the same job with broken evidence, or with another number", () => {
    expect(classifyFailureReread(candidate, lookOf(readyFacts("fenceMatches"), bundleOf()))).toBe(
      "pdf_render_failed",
    );
    expect(
      classifyFailureReread(
        candidate,
        lookOf(readyFacts(), bundleOf(), { number: "SLMD-2026-000002" }),
      ),
    ).toBe("pdf_render_failed");
  });
});

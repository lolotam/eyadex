import { describe, expect, it } from "vitest";

import { pdfPublishDecision, type PdfPublishFacts } from "./pdf-publish-check.ts";

const ELIGIBLE_CURRENT: PdfPublishFacts = {
  clinic: {
    status: "active",
    subscriptionActive: true,
    financeEnabled: true,
    revision: "1",
  },
  patient: { revision: "2" },
  branch: { revision: "3" },
  invoice: { patientId: "patient-1", branchId: "branch-1", version: 4 },
  job: { invoiceVersion: 4, renderRevision: "typst:1:3:2" },
  rendered: { patientId: "patient-1", branchId: "branch-1" },
  rendererRevision: "typst",
};

describe("pdfPublishDecision", () => {
  it("answers publish when clinic is eligible, renderer matches and all sources are current", () => {
    expect(pdfPublishDecision(ELIGIBLE_CURRENT)).toBe("publish");
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        clinic: { ...ELIGIBLE_CURRENT.clinic, status: "trial" },
      }),
    ).toBe("publish");
  });

  it("answers ineligible for suspended clinic, ended subscription or disabled finance", () => {
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        clinic: { ...ELIGIBLE_CURRENT.clinic, status: "suspended" },
      }),
    ).toBe("ineligible");
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        clinic: { ...ELIGIBLE_CURRENT.clinic, subscriptionActive: false },
      }),
    ).toBe("ineligible");
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        clinic: { ...ELIGIBLE_CURRENT.clinic, financeEnabled: false },
      }),
    ).toBe("ineligible");
  });

  it("answers renderer_mismatch when prefix differs or job render revision is unparsable", () => {
    expect(pdfPublishDecision({ ...ELIGIBLE_CURRENT, rendererRevision: "typst-next" })).toBe(
      "renderer_mismatch",
    );
    for (const bad of ["", "typst:01:3:2", ":1:3:2", "typst:1:3"]) {
      expect(
        pdfPublishDecision({
          ...ELIGIBLE_CURRENT,
          job: { ...ELIGIBLE_CURRENT.job, renderRevision: bad },
        }),
      ).toBe("renderer_mismatch");
    }
  });

  it("answers stale when patient, branch or invoice is missing", () => {
    expect(pdfPublishDecision({ ...ELIGIBLE_CURRENT, patient: null })).toBe("stale");
    expect(pdfPublishDecision({ ...ELIGIBLE_CURRENT, branch: null })).toBe("stale");
    expect(pdfPublishDecision({ ...ELIGIBLE_CURRENT, invoice: null })).toBe("stale");
  });

  it("answers stale when rendered patient or branch differs from invoice links", () => {
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        rendered: { ...ELIGIBLE_CURRENT.rendered, patientId: "patient-other" },
      }),
    ).toBe("stale");
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        rendered: { ...ELIGIBLE_CURRENT.rendered, branchId: "branch-other" },
      }),
    ).toBe("stale");
  });

  it("answers stale when invoice version differs from the job version", () => {
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        invoice: { ...ELIGIBLE_CURRENT.invoice!, version: 5 },
      }),
    ).toBe("stale");
  });

  it("answers stale on each display revision axis independently", () => {
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        clinic: { ...ELIGIBLE_CURRENT.clinic, revision: "2" },
      }),
    ).toBe("stale");
    expect(pdfPublishDecision({ ...ELIGIBLE_CURRENT, branch: { revision: "4" } })).toBe("stale");
    expect(pdfPublishDecision({ ...ELIGIBLE_CURRENT, patient: { revision: "3" } })).toBe("stale");
  });

  it("orders precedence: ineligible beats renderer_mismatch beats stale", () => {
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        clinic: { ...ELIGIBLE_CURRENT.clinic, status: "suspended" },
        rendererRevision: "other",
        patient: null,
        invoice: null,
      }),
    ).toBe("ineligible");
    expect(
      pdfPublishDecision({
        ...ELIGIBLE_CURRENT,
        rendererRevision: "other",
        branch: null,
        invoice: { ...ELIGIBLE_CURRENT.invoice!, version: 99 },
      }),
    ).toBe("renderer_mismatch");
  });
});

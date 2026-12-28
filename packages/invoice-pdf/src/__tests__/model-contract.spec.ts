import { describe, expect, it } from "vitest";
import type { Invoice } from "@eyadex/contracts/finance";
import { invoicePdfModel } from "../index.ts";

const header = {
  clinicAr: "عيادة تجريبية",
  clinicEn: "Synthetic Clinic",
  timezone: "Asia/Kuwait",
  address: null,
  phone: null,
  commercialRegNo: null,
};
const invoice: Invoice = {
  id: "INTERNAL-INVOICE",
  number: "SYN-2026-000001",
  status: "issued",
  source: "manual",
  sourceId: null,
  branchId: "INTERNAL-BRANCH",
  branchNameAr: "فرع تجريبي",
  branchNameEn: "Synthetic Branch",
  patientId: "INTERNAL-PATIENT",
  issuedAt: "2026-01-01T22:30:00.000Z",
  currency: "KWD",
  currencyExponent: 3,
  subtotalMinor: "9223372036854775807",
  discountMinor: "1",
  taxRateBp: 0,
  taxMinor: "0",
  totalMinor: "7",
  invoiceDiscount: null,
  lines: [
    {
      position: 0,
      kind: "free",
      serviceId: null,
      providerId: "INTERNAL-PROVIDER",
      descriptionAr: "فحص تجريبي",
      descriptionEn: "Synthetic examination",
      quantity: 2,
      unitPriceMinor: "500",
      discount: { kind: "pct", bp: 125, reason: "سبب تجريبي" },
      lineTotalMinor: "499",
    },
  ],
  voidReason: null,
  voidedAt: null,
  version: 3,
};

// The parity digest in model-parity.spec.ts cannot see these branches: its 36 cases force a non-zero
// tax and non-null contact rows. They live here so `pnpm --filter @eyadex/invoice-pdf test` proves
// the package's own contract without running a consumer's suite.
describe("the package's own contract", () => {
  it("omits the tax row and the optional contact rows the source leaves empty", () => {
    const model = invoicePdfModel(invoice, header, "مراجع تجريبي");
    expect(model.totals.map((row) => row.en)).toEqual(["Subtotal", "Discount", "Total"]);
    expect(model.header).toEqual([{ ar: "فرع تجريبي", en: "Synthetic Branch" }]);
  });

  it("keeps only the named print fields when the source carries private data", () => {
    const source = { ...invoice, privateNote: "PRIVATE-NOTE" };
    const clinic = { ...header, privatePhone: "PRIVATE-PHONE" };
    const serialized = JSON.stringify(invoicePdfModel(source, clinic, "مراجع تجريبي"));
    for (const marker of ["INTERNAL-", "PRIVATE-", "patientId", "sourceId", "providerId"]) {
      expect(serialized).not.toContain(marker);
    }
  });

  it.each([
    ["a blank display name", invoice, " "],
    ["a currency exponent the contracts do not define", { ...invoice, currencyExponent: 2 }, "س"],
    ["void facts with no reason or date", { ...invoice, status: "void" as const }, "س"],
    [
      "more than the permitted 50 lines",
      { ...invoice, lines: Array.from({ length: 51 }, () => invoice.lines[0]!) },
      "س",
    ],
    ["a control character in the display name", invoice, "Synthetic\nPatient"],
    ["a bidi override in the display name", invoice, "Synthetic\u202ePatient"],
  ])("refuses %s", (_case, source, patientName) => {
    expect(() => invoicePdfModel(source as Invoice, header, patientName)).toThrow(
      "pdf_model_invalid",
    );
  });

  // A locale-data bump changes the Arabic long date. Comparing against a locally built formatter
  // keeps that failure readable, where the digest in model-parity.spec.ts reports two hex strings.
  it("prints both dates from the ICU locale data", () => {
    const model = invoicePdfModel(invoice, header, "مراجع تجريبي");
    expect(model.dateEn).toBe("2 January 2026");
    expect(model.dateAr).toBe(
      new Intl.DateTimeFormat("ar-KW", {
        dateStyle: "long",
        timeZone: "Asia/Kuwait",
      }).format(new Date(invoice.issuedAt)),
    );
  });
});

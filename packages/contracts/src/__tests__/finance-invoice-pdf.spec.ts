import { describe, expect, it } from "vitest";

import {
  INVOICE_PDF_STATUSES,
  invoicePdfEmptySchema,
  invoicePdfStatusSchema,
  requestInvoicePdfResponseSchema,
  type InvoicePdfStatus,
} from "../finance-invoice-pdf.ts";

describe("invoice PDF contract schemas (P1)", () => {
  it("lists exactly the five allowed status values", () => {
    expect(INVOICE_PDF_STATUSES).toEqual([
      "pending",
      "ready",
      "request_required",
      "failed",
      "cancelled",
    ]);
  });

  it.each(INVOICE_PDF_STATUSES)("accepts exact status payload %s", (status) => {
    const parsed: InvoicePdfStatus = invoicePdfStatusSchema.parse({ status });
    expect(parsed).toEqual({ status });
  });

  it("rejects extra keys, missing status, unknown status and non-objects", () => {
    expect(invoicePdfStatusSchema.safeParse({ status: "ready", jobId: "j1" }).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse({ status: "ready", extra: null }).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse({}).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse({ status: "queued" }).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse({ status: "invalid_ready" }).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse({ status: "READY" }).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse({ status: "" }).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse(null).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse("ready").success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse([]).success).toBe(false);
    expect(invoicePdfStatusSchema.safeParse(42).success).toBe(false);
  });

  it("invoicePdfEmptySchema accepts only a strict empty object", () => {
    expect(invoicePdfEmptySchema.parse({})).toEqual({});
    expect(invoicePdfEmptySchema.safeParse({ invoiceId: "x" }).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse({ force: true }).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse({ nested: {} }).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse({ a: null }).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse({ a: undefined }).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse(null).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse([]).success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse("{}").success).toBe(false);
    expect(invoicePdfEmptySchema.safeParse(0).success).toBe(false);
  });

  it.each(INVOICE_PDF_STATUSES)(
    "requestInvoicePdfResponseSchema accepts exact status payload %s",
    (status) => {
      const parsed: InvoicePdfStatus = requestInvoicePdfResponseSchema.parse({ status });
      expect(parsed).toEqual({ status });
    },
  );

  it("requestInvoicePdfResponseSchema rejects extra keys, missing status, unknown values and non-objects", () => {
    expect(
      requestInvoicePdfResponseSchema.safeParse({ status: "pending", jobId: "j1" }).success,
    ).toBe(false);
    expect(
      requestInvoicePdfResponseSchema.safeParse({ status: "ready", extra: null }).success,
    ).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse({}).success).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse({ status: "queued" }).success).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse({ status: "invalid_ready" }).success).toBe(
      false,
    );
    expect(requestInvoicePdfResponseSchema.safeParse({ status: "PENDING" }).success).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse({ status: "" }).success).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse(null).success).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse("pending").success).toBe(false);
    expect(requestInvoicePdfResponseSchema.safeParse([]).success).toBe(false);
  });
});

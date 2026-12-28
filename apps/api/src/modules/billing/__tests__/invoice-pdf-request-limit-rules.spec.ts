import { describe, expect, it } from "vitest";

import { invoicePdfRequestLimitRules } from "../domain/invoice-pdf-rate-limit.ts";

describe("invoicePdfRequestLimitRules", () => {
  it("returns the user rule first and the clinic rule second with exact bounds", () => {
    const clinicId = "0192bbbb-0000-7000-8000-000000000010";
    const userId = "0192bbbb-0000-7000-8000-000000000020";
    expect(invoicePdfRequestLimitRules({ clinicId, userId })).toStrictEqual([
      {
        route: "invoice-pdf-request",
        dimension: "user",
        value: `${clinicId}:${userId}`,
        limit: { max: 10, windowMs: 60_000 },
      },
      {
        route: "invoice-pdf-request",
        dimension: "clinic",
        value: clinicId,
        limit: { max: 100, windowMs: 60_000 },
      },
    ]);
  });
});

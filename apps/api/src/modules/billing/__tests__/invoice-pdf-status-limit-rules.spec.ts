import { describe, expect, it } from "vitest";

import { invoicePdfStatusLimitRules } from "../domain/invoice-pdf-rate-limit.ts";

describe("invoicePdfStatusLimitRules", () => {
  it("returns the user rule first and the clinic rule second with exact bounds", () => {
    const clinicId = "0192aaaa-0000-7000-8000-000000000010";
    const userId = "0192aaaa-0000-7000-8000-000000000020";
    expect(invoicePdfStatusLimitRules({ clinicId, userId })).toStrictEqual([
      {
        route: "invoice-pdf-status",
        dimension: "user",
        value: `${clinicId}:${userId}`,
        limit: { max: 60, windowMs: 60_000 },
      },
      {
        route: "invoice-pdf-status",
        dimension: "clinic",
        value: clinicId,
        limit: { max: 600, windowMs: 60_000 },
      },
    ]);
  });
});

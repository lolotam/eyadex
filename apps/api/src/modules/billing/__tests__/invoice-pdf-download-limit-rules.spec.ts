import { describe, expect, it } from "vitest";

import {
  invoicePdfDownloadLimitRules,
  invoicePdfRequestLimitRules,
  invoicePdfStatusLimitRules,
} from "../domain/invoice-pdf-rate-limit.ts";

describe("invoicePdfDownloadLimitRules (P13 HTTP / P7)", () => {
  const clinicId = "0192bbbb-0000-7000-8000-000000000010";
  const userId = "0192bbbb-0000-7000-8000-000000000020";

  it("returns user rule first (10/60s) and clinic rule second (100/60s) under invoice-pdf-download", () => {
    expect(invoicePdfDownloadLimitRules({ clinicId, userId })).toStrictEqual([
      {
        route: "invoice-pdf-download",
        dimension: "user",
        value: `${clinicId}:${userId}`,
        limit: { max: 10, windowMs: 60_000 },
      },
      {
        route: "invoice-pdf-download",
        dimension: "clinic",
        value: clinicId,
        limit: { max: 100, windowMs: 60_000 },
      },
    ]);
  });

  it("keeps its route label distinct from status and request limiters", () => {
    const download = invoicePdfDownloadLimitRules({ clinicId, userId })[0]?.route;
    const status = invoicePdfStatusLimitRules({ clinicId, userId })[0]?.route;
    const request = invoicePdfRequestLimitRules({ clinicId, userId })[0]?.route;
    expect(download).toBe("invoice-pdf-download");
    expect(download).not.toBe(status);
    expect(download).not.toBe(request);
  });

  it("scopes the user dimension to clinicId:userId so another clinic never shares a bucket", () => {
    const otherClinicId = "0192bbbb-0000-7000-8000-000000000099";
    const first = invoicePdfDownloadLimitRules({ clinicId, userId });
    const second = invoicePdfDownloadLimitRules({ clinicId: otherClinicId, userId });
    expect(first[0]?.value).not.toBe(second[0]?.value);
    expect(first[1]?.value).not.toBe(second[1]?.value);
  });
});

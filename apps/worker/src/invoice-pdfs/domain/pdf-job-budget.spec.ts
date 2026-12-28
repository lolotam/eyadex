import { describe, expect, it } from "vitest";

import {
  PDF_HEARTBEAT_INTERVAL_MS,
  PDF_LOGO_GET_MAX_MS,
  PDF_PUBLICATION_RESERVE_MS,
  PDF_RENDER_ADMISSION_MS,
  pdfJobBudget,
} from "./pdf-job-budget.ts";

describe("pdfJobBudget constants", () => {
  it("exports the contracted operational constants", () => {
    expect(PDF_PUBLICATION_RESERVE_MS).toBe(5_000);
    expect(PDF_RENDER_ADMISSION_MS).toBe(38_000);
    expect(PDF_LOGO_GET_MAX_MS).toBe(10_000);
    expect(PDF_HEARTBEAT_INTERVAL_MS).toBe(10_000);
  });
});

describe("pdfJobBudget", () => {
  it("subtracts the 500 ms arrival allowance and the 5 000 ms publication reserve", () => {
    const budget = pdfJobBudget(1_000, 60_000);
    expect(budget.remainingMs(1_000)).toBe(59_500);
    expect(budget.workMs(1_000)).toBe(54_500);
    expect(budget.remainingMs(11_000)).toBe(49_500);
    expect(budget.workMs(11_000)).toBe(44_500);
  });

  it("floors fractional milliseconds and never goes negative", () => {
    const budget = pdfJobBudget(1_000.25, 10_000);
    expect(budget.remainingMs(1_000.6)).toBe(9_499);
    expect(budget.workMs(1_000.6)).toBe(4_499);
    expect(budget.remainingMs(10_500)).toBe(0);
    expect(budget.workMs(10_500)).toBe(0);
    expect(budget.remainingMs(20_000)).toBe(0);
    expect(budget.workMs(5_501)).toBe(0);
    expect(budget.remainingMs(5_501)).toBe(4_999);
  });

  it("handles a zero remaining duration without throwing", () => {
    const budget = pdfJobBudget(500, 0);
    expect(budget.remainingMs(500)).toBe(0);
    expect(budget.workMs(500)).toBe(0);
  });

  it("keeps the cutoff fixed even if now moves backward or forward", () => {
    const budget = pdfJobBudget(10_000, 20_000);
    expect(budget.remainingMs(15_000)).toBe(14_500);
    expect(budget.remainingMs(29_500)).toBe(0);
    expect(budget.remainingMs(12_000)).toBe(17_500);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects non-finite entryMs %s with TypeError",
    (entryMs) => {
      expect(() => pdfJobBudget(entryMs, 60_000)).toThrow(TypeError);
    },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid deadlineRemainingMs %s with TypeError",
    (remaining) => {
      expect(() => pdfJobBudget(0, remaining)).toThrow(TypeError);
    },
  );
});

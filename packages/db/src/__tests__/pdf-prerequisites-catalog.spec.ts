import { describe, expect, it, vi } from "vitest";

import type { Tx } from "../tenant.ts";
import { PdfBaselineError, verifyPdfBaseline } from "@eyadex/db/pdf-prerequisites-catalog";

const CHECK_NAMES = [
  "ledger_tables",
  "update_columns",
  "policies",
  "revision_columns",
  "triggers",
  "private_functions",
  "function_grants",
  "capacity_table",
] as const;

const CHECK_MARKERS: readonly string[] = [
  "relforcerowsecurity",
  "app_update",
  "pg_policy",
  "pdf_display_revision",
  "pg_trigger",
  "prosecdef",
  "aclexplode",
  "invoice_pdf_capacity",
];

function sqlTextOf(query: unknown): string {
  const chunks = (query as { queryChunks?: readonly unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return String(query);
  return chunks
    .map((chunk) => {
      if (chunk && typeof chunk === "object" && "value" in chunk) {
        const value = (chunk as { value: unknown }).value;
        return Array.isArray(value) ? value.join("") : String(value);
      }
      return "";
    })
    .join("");
}

function fakeTx(respond: (callIndex: number) => Promise<unknown>): {
  readonly tx: Tx;
  readonly execute: ReturnType<typeof vi.fn>;
  readonly queries: string[];
} {
  let index = 0;
  const queries: string[] = [];
  const execute = vi.fn(async (query: unknown) => {
    queries.push(sqlTextOf(query));
    const current = index;
    index += 1;
    return respond(current);
  });
  return { tx: { execute } as unknown as Tx, execute, queries };
}

async function expectBaselineError(
  run: () => Promise<void>,
  label: string,
): Promise<PdfBaselineError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(PdfBaselineError);
  const err = caught as PdfBaselineError;
  expect(err.name, label).toBe("PdfBaselineError");
  expect(err.message, label).toBe("pdf_baseline_invalid");
  expect(err.cause, label).toBeUndefined();
  return err;
}

describe("verifyPdfBaseline (@eyadex/db/pdf-prerequisites-catalog)", () => {
  it("runs all eight catalogue checks once in exact order when each returns ok === true", async () => {
    const { tx, execute, queries } = fakeTx(async () => [{ ok: true }]);
    await expect(verifyPdfBaseline(tx)).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(CHECK_NAMES.length);
    CHECK_MARKERS.forEach((marker, idx) => {
      expect(queries[idx], `${CHECK_NAMES[idx]} at #${idx}`).toContain(marker);
    });
  });

  it("consults only the first row and throws a fresh PdfBaselineError per failure", async () => {
    const first = await expectBaselineError(
      () => verifyPdfBaseline(fakeTx(async () => [{ ok: false }, { ok: true }]).tx),
      "second-row-ignored",
    );
    const second = await expectBaselineError(
      () => verifyPdfBaseline(fakeTx(async () => [{ ok: false }]).tx),
      "fresh-instance",
    );
    expect(second).not.toBe(first);
  });

  it.each(CHECK_NAMES.map((name, idx) => [name, idx] as const))(
    "stops immediately with neutral PdfBaselineError when %s (#%i) returns ok: false",
    async (name, failIndex) => {
      const { tx, execute } = fakeTx(async (i) => [{ ok: i === failIndex ? false : true }]);
      await expectBaselineError(() => verifyPdfBaseline(tx), `${name}:false`);
      expect(execute).toHaveBeenCalledTimes(failIndex + 1);
    },
  );

  it.each(CHECK_NAMES.map((name, idx) => [name, idx] as const))(
    "fails closed when %s (#%i) returns ok: null",
    async (name, failIndex) => {
      const { tx, execute } = fakeTx(async (i) => [{ ok: i === failIndex ? null : true }]);
      await expectBaselineError(() => verifyPdfBaseline(tx), `${name}:null`);
      expect(execute).toHaveBeenCalledTimes(failIndex + 1);
    },
  );

  it.each(CHECK_NAMES.map((name, idx) => [name, idx] as const))(
    "fails closed when %s (#%i) returns no rows",
    async (name, failIndex) => {
      const { tx, execute } = fakeTx(async (i) => (i === failIndex ? [] : [{ ok: true }]));
      await expectBaselineError(() => verifyPdfBaseline(tx), `${name}:empty`);
      expect(execute).toHaveBeenCalledTimes(failIndex + 1);
    },
  );

  it.each(CHECK_NAMES.map((name, idx) => [name, idx] as const))(
    "fails closed without cause or SQL leakage when %s (#%i) rejects",
    async (name, failIndex) => {
      const secret = new Error("SELECT secret_canary FROM pg_class");
      const { tx, execute } = fakeTx(async (i) => {
        if (i === failIndex) throw secret;
        return [{ ok: true }];
      });
      await expectBaselineError(() => verifyPdfBaseline(tx), `${name}:reject`);
      expect(execute).toHaveBeenCalledTimes(failIndex + 1);
    },
  );

  it("requires strict boolean true (rejects truthy non-boolean values)", async () => {
    for (const value of [1, "true", "t", {}]) {
      const { tx } = fakeTx(async () => [{ ok: value }]);
      await expectBaselineError(() => verifyPdfBaseline(tx), `non-boolean:${String(value)}`);
    }
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

type RecordedCall = { readonly sql: string; readonly params: readonly unknown[] };
type Responder = (call: RecordedCall, index: number) => unknown[] | Promise<unknown[]>;

const driver = vi.hoisted(() => ({
  begins: 0,
  calls: [] as RecordedCall[],
  respond: (() => []) as Responder,
  commitError: undefined as unknown,
  PostgresErrorCtor: undefined as (new (fields: Record<string, unknown>) => Error) | undefined,
}));

vi.mock("postgres", async (importOriginal) => {
  const actual = await importOriginal<{
    default: { PostgresError: new (fields: Record<string, unknown>) => Error };
  }>();
  driver.PostgresErrorCtor = actual.default.PostgresError;
  const factory = () => ({
    begin: async (fn: (tx: unknown) => Promise<unknown>) => {
      driver.begins += 1;
      const tx = (strings: TemplateStringsArray, ...params: unknown[]) => {
        const sql = strings.join("$").replace(/\s+/g, " ").trim();
        const call = { sql, params };
        driver.calls.push(call);
        return Promise.resolve(driver.respond(call, driver.calls.length - 1));
      };
      const result = await fn(tx);
      if (driver.commitError !== undefined) throw driver.commitError;
      return result;
    },
    end: async () => undefined,
  });
  return { default: Object.assign(factory, { PostgresError: actual.default.PostgresError }) };
});

import { DatabaseError, TenantContextViolationError, createDispatcherOutbox } from "../index.ts";

const URL = "postgres://eyadex_dispatcher:unused@127.0.0.1:1/eyadex";
const LOWER = "019a1111-2222-7333-8444-555555555555";
const UPPER = "019A1111-2222-7333-8444-555555555555";
const NIL = "00000000-0000-0000-0000-000000000000";
const TIMEOUT_MS = 12_000;

const norm = (sql: string) => sql.toLowerCase();

function stepKind(sql: string): string {
  const s = norm(sql);
  if (s.includes("pg_auth_members") && s.includes("session_user")) return "open";
  if (s.includes("set_config('app.clinic_id'") && s.includes("true")) return "set";
  if (s.includes("purge_invoice_pdf_evidence")) return "purge";
  if (s.includes("set_config('app.clinic_id'") && s.includes("false")) return "clear";
  if (s.includes("current_setting('statement_timeout'")) return "read";
  if (s.includes("current_setting('app.clinic_id'")) return "verify";
  return `unknown:${sql}`;
}

function happyRow(kind: string, clinicId: string): Record<string, unknown> {
  switch (kind) {
    case "open":
      return { ok: true };
    case "set":
      return { clinic: clinicId, set_config: clinicId };
    case "purge":
      return { purge_invoice_pdf_evidence: "" };
    case "read":
      return {
        clinic: clinicId,
        db_role: "eyadex_dispatcher",
        login_role: "eyadex_dispatcher",
        statement_timeout: "12s",
        idle_timeout: "12s",
        statement_timeout_val: "12s",
        idle_in_transaction_session_timeout: "12s",
      };
    case "clear":
      return { clinic: "", set_config: "" };
    case "verify":
      return { clinic: "", current_setting: "" };
    default:
      throw new Error(`unexpected statement kind: ${kind}`);
  }
}

function makeOutbox() {
  return createDispatcherOutbox({ url: URL, transactionTimeoutMs: TIMEOUT_MS });
}

function expectBreach(error: unknown, breach: string): void {
  expect(error).toBeInstanceOf(TenantContextViolationError);
  expect((error as TenantContextViolationError).breach).toBe(breach);
}

beforeEach(() => {
  driver.begins = 0;
  driver.calls = [];
  driver.commitError = undefined;
  driver.respond = () => [];
});

describe("dispatcher purgeInvoicePdfEvidence", () => {
  it("rejects invalid clinic ids before begin", async () => {
    const outbox = makeOutbox();
    const invalid: unknown[] = [
      null,
      undefined,
      123,
      {},
      [LOWER],
      "",
      "   ",
      ` ${LOWER}`,
      `${LOWER} `,
      LOWER.replace(/-/g, ""),
      "019a1111-2222-7333-8444-55555555555",
      "019a1111-2222-7333-8444-5555555555555",
      "019a1111-2222-7333-844455555555",
      "019a1111-2222-7333-8444-55555555555g",
      "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
    ];
    for (const bad of invalid) {
      await expect(outbox.purgeInvoicePdfEvidence(bad as string)).rejects.toMatchObject({
        name: "TypeError",
        message: "clinicId must be a UUID",
      });
    }
    expect(driver.begins).toBe(0);
    expect(driver.calls).toHaveLength(0);
  });

  it("checks and clears one dispatcher transaction", async () => {
    for (const clinicId of [LOWER, UPPER, NIL]) {
      driver.begins = 0;
      driver.calls = [];
      driver.commitError = undefined;
      driver.respond = (call) => [happyRow(stepKind(call.sql), clinicId)];
      const outbox = makeOutbox();
      await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
      expect(driver.begins).toBe(1);
      expect(driver.calls.map((c) => stepKind(c.sql))).toEqual([
        "open",
        "set",
        "purge",
        "read",
        "clear",
        "verify",
      ]);
      // Exact clinic spelling is bound without trimming, lowercasing or rewriting.
      expect(driver.calls[1]!.params).toEqual([clinicId]);
      // Fixed zero-argument function call.
      expect(driver.calls[2]!.params).toEqual([]);
      expect(norm(driver.calls[2]!.sql)).toContain("public.purge_invoice_pdf_evidence()");
      // Read before clear; clear at session scope.
      expect(driver.calls[4]!.sql.toLowerCase()).toContain("false");
    }

    // Open check failures stop before setting any clinic.
    for (const rows of [[], [{ ok: false }]]) {
      driver.begins = 0;
      driver.calls = [];
      driver.respond = (call) =>
        stepKind(call.sql) === "open" ? rows : [happyRow(stepKind(call.sql), LOWER)];
      await expect(makeOutbox().purgeInvoicePdfEvidence(LOWER)).rejects.toBeInstanceOf(Error);
      expect(driver.begins).toBe(1);
      expect(driver.calls.map((c) => stepKind(c.sql))).toEqual(["open"]);
    }

    const r = (override: Record<string, unknown>) => [{ ...happyRow("read", LOWER), ...override }];
    const breachCases: readonly [string, string, unknown[], string, number][] = [
      ["missing set row", "set", [], "clinic", 2],
      ["wrong set value", "set", [{ clinic: UPPER, set_config: UPPER }], "clinic", 2],
      ["missing read row", "read", [], "clinic", 4],
      ["clinic mismatch", "read", r({ clinic: NIL }), "clinic", 4],
      ["current_user mismatch", "read", r({ db_role: "eyadex_app" }), "role", 4],
      ["session_user mismatch", "read", r({ login_role: "eyadex_app" }), "role", 4],
      [
        "statement_timeout mismatch",
        "read",
        r({ statement_timeout: "5s", statement_timeout_val: "5s" }),
        "statement-timeout",
        4,
      ],
      [
        "idle_timeout mismatch",
        "read",
        r({ idle_timeout: "0", idle_in_transaction_session_timeout: "0" }),
        "idle-timeout",
        4,
      ],
      ["missing clear row", "clear", [], "clinic", 5],
      ["non-empty clear value", "clear", [{ clinic: LOWER, set_config: LOWER }], "clinic", 5],
      ["missing verify row", "verify", [], "clinic", 6],
      [
        "non-empty verify value",
        "verify",
        [{ clinic: LOWER, current_setting: LOWER }],
        "clinic",
        6,
      ],
    ];
    const order = ["open", "set", "purge", "read", "clear", "verify"];

    for (const [label, at, rows, breach, count] of breachCases) {
      driver.begins = 0;
      driver.calls = [];
      driver.respond = (call) =>
        stepKind(call.sql) === at ? rows : [happyRow(stepKind(call.sql), LOWER)];
      const failure = await makeOutbox()
        .purgeInvoicePdfEvidence(LOWER)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expectBreach(failure, breach);
      expect(driver.begins, label).toBe(1);
      expect(
        driver.calls.map((x) => stepKind(x.sql)),
        label,
      ).toEqual(order.slice(0, count));
    }

    // Thrown query becomes DatabaseError without later body work or retry.
    driver.begins = 0;
    driver.calls = [];
    driver.respond = (call) => {
      if (stepKind(call.sql) === "purge") {
        throw new driver.PostgresErrorCtor!({ code: "40P01" });
      }
      return [happyRow(stepKind(call.sql), LOWER)];
    };
    const queryFailure = await makeOutbox()
      .purgeInvoicePdfEvidence(LOWER)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(queryFailure).toBeInstanceOf(DatabaseError);
    expect((queryFailure as DatabaseError).code).toBe("40P01");
    expect(driver.begins).toBe(1);
    expect(driver.calls.map((x) => stepKind(x.sql))).toEqual(["open", "set", "purge"]);

    // Rejected commit surfaces the sanitized error with no retry.
    driver.begins = 0;
    driver.calls = [];
    driver.respond = (call) => [happyRow(stepKind(call.sql), LOWER)];
    driver.commitError = new driver.PostgresErrorCtor!({ code: "08006" });
    const commitFailure = await makeOutbox()
      .purgeInvoicePdfEvidence(LOWER)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(commitFailure).toBeInstanceOf(DatabaseError);
    expect((commitFailure as DatabaseError).code).toBe("08006");
    expect(driver.begins).toBe(1);
  });
});

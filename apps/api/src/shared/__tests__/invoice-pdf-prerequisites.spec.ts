import { ConfigurationError } from "@eyadex/observability";
import type { Database, Tx } from "@eyadex/db";
import { describe, expect, it, vi } from "vitest";

import { verifyInvoicePdfApiDatabase } from "../invoice-pdf-prerequisites.ts";

function fakeDb(
  execute: (query: unknown) => Promise<unknown>,
  wrap?: (fn: (tx: Tx) => Promise<void>) => Promise<void>,
): {
  readonly db: Pick<Database, "withNoTenant">;
  readonly withNoTenant: ReturnType<typeof vi.fn>;
  readonly execute: ReturnType<typeof vi.fn>;
} {
  const exec = vi.fn(execute);
  const tx = { execute: exec } as unknown as Tx;
  const withNoTenant = vi.fn(async (fn: (inner: Tx) => Promise<void>) => {
    if (wrap) {
      await wrap(fn);
      return;
    }
    await fn(tx);
  });
  return {
    db: { withNoTenant } as Pick<Database, "withNoTenant">,
    withNoTenant,
    execute: exec,
  };
}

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

async function expectDatabaseUrlError(run: () => Promise<void>, label: string): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(ConfigurationError);
  const err = caught as ConfigurationError;
  expect(err.name, label).toBe("ConfigurationError");
  expect(err.variables, label).toEqual(["DATABASE_URL"]);
  expect(err.message, label).toBe("Invalid API configuration: DATABASE_URL — see .env.example");
  expect(err.cause, label).toBeUndefined();
}

describe("verifyInvoicePdfApiDatabase — P21 catalogue (unit)", () => {
  it("runs one withNoTenant transaction checking current_user = eyadex_app then eight catalogue queries", async () => {
    const { db, withNoTenant, execute } = fakeDb(async () => undefined);
    let calls = 0;
    const seenSql: string[] = [];
    execute.mockImplementation(async (query: unknown) => {
      seenSql.push(sqlTextOf(query));
      calls += 1;
      if (calls === 1) return [{ db_role: "eyadex_app" }];
      return [{ ok: true }];
    });

    await expect(verifyInvoicePdfApiDatabase(db)).resolves.toBeUndefined();
    expect(withNoTenant).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(9);
    expect(seenSql[0]).toContain("current_user");
    expect(seenSql[0]).not.toContain("session_user");
  });

  it.each(["eyadex_platform", "eyadex_auth", "eyadex_dispatcher", "postgres", ""])(
    "rejects wrong current_user role %j before running catalogue queries",
    async (role) => {
      const { db, execute } = fakeDb(async () => [{ db_role: role }]);
      await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(db), `role:${role}`);
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects a missing role row even when catalogue queries answer ok: true", async () => {
    let calls = 0;
    const { db, execute } = fakeDb(async () => {
      calls += 1;
      if (calls === 1) return [];
      return [{ ok: true }];
    });
    await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(db), "role-missing");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7])(
    "rejects failed catalogue check #%i as sanitized DATABASE_URL ConfigurationError",
    async (failCheckIndex) => {
      let calls = 0;
      const { db, execute } = fakeDb(async () => {
        calls += 1;
        if (calls === 1) return [{ db_role: "eyadex_app" }];
        return [{ ok: calls - 2 === failCheckIndex ? false : true }];
      });
      await expectDatabaseUrlError(
        () => verifyInvoicePdfApiDatabase(db),
        `check:${failCheckIndex}`,
      );
      expect(execute).toHaveBeenCalledTimes(failCheckIndex + 2);
    },
  );

  it("rejects SQL errors, session errors, timeouts, and commit faults without cause", async () => {
    const sqlFault = fakeDb(async () => {
      throw new Error("permission denied for relation secret_canary");
    });
    await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(sqlFault.db), "sql-fault");

    const commitFault = fakeDb(
      async () => [{ db_role: "eyadex_app" }],
      async (fn) => {
        await fn({ execute: vi.fn(async () => [{ ok: true }]) } as unknown as Tx);
        throw new Error("commit timeout secret_canary");
      },
    );
    await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(commitFault.db), "commit-fault");
  });

  it("throws a fresh ConfigurationError instance on each failure", async () => {
    const db = fakeDb(async () => [{ db_role: "eyadex_platform" }]).db;
    const first = await verifyInvoicePdfApiDatabase(db).catch((e: unknown) => e);
    const second = await verifyInvoicePdfApiDatabase(db).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ConfigurationError);
    expect(second).toBeInstanceOf(ConfigurationError);
    expect(second).not.toBe(first);
  });
});

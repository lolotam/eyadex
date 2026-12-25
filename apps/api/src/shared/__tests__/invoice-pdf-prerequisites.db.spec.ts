import { randomUUID } from "node:crypto";
import { createDatabase, type Database, type Tx } from "@eyadex/db";
import { ConfigurationError } from "@eyadex/observability";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { verifyInvoicePdfApiDatabase } from "../invoice-pdf-prerequisites.ts";
import { createMigratedDb, dropDb, needEnv, urlForDb } from "./disposable-baseline-fixtures.ts";

const ids = { newId: randomUUID };
const suffix = randomUUID().slice(0, 8);

const DB_0078 = `eyadex_d_api_0078_${suffix}`;
const DB_0077 = `eyadex_d_api_0077_${suffix}`;
const DB_0076 = `eyadex_d_api_0076_${suffix}`;

function openDb(urlEnv: string, role: "eyadex_app" | "eyadex_platform", dbName: string): Database {
  return createDatabase({
    url: urlForDb(needEnv(urlEnv), dbName),
    role,
    ids,
    maxConnections: 2,
    transactionTimeoutMs: 5_000,
    connectTimeoutSeconds: 2,
  });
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

describe("verifyInvoicePdfApiDatabase — P21 catalogue (real PostgreSQL)", () => {
  let app0078: Database;
  let platform0078: Database;
  let app0077: Database;
  let app0076: Database;

  beforeAll(() => {
    createMigratedDb(DB_0078, "0078");
    createMigratedDb(DB_0077, "0077");
    createMigratedDb(DB_0076, "0076");
    app0078 = openDb("EYADEX_TEST_APP_URL", "eyadex_app", DB_0078);
    platform0078 = openDb("EYADEX_TEST_PLATFORM_URL", "eyadex_platform", DB_0078);
    app0077 = openDb("EYADEX_TEST_APP_URL", "eyadex_app", DB_0077);
    app0076 = openDb("EYADEX_TEST_APP_URL", "eyadex_app", DB_0076);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([
      app0078?.close(),
      platform0078?.close(),
      app0077?.close(),
      app0076?.close(),
    ]);
    dropDb(DB_0078);
    dropDb(DB_0077);
    dropDb(DB_0076);
  }, 30_000);

  it("passes on a valid 0078 baseline with one withNoTenant transaction and nine SELECTs", async () => {
    let wraps = 0;
    let queries = 0;
    const spied: Pick<Database, "withNoTenant"> = {
      withNoTenant: (fn) => {
        wraps += 1;
        return app0078.withNoTenant((tx) =>
          fn({
            execute: (query: Parameters<Tx["execute"]>[0]) => {
              queries += 1;
              return tx.execute(query);
            },
          } as unknown as Tx),
        );
      },
    };
    await expect(verifyInvoicePdfApiDatabase(spied)).resolves.toBeUndefined();
    expect(wraps).toBe(1);
    expect(queries).toBe(9);
  });

  it("rejects a pre-ledger 0076 database with sanitized DATABASE_URL error", async () => {
    await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(app0076), "0076");
  });

  it("rejects a 0077-only database with sanitized DATABASE_URL error", async () => {
    await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(app0077), "0077");
  });

  it("rejects a wrong database login (eyadex_platform) with sanitized DATABASE_URL error", async () => {
    await expectDatabaseUrlError(() => verifyInvoicePdfApiDatabase(platform0078), "platform-role");
  });
});

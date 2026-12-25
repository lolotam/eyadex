import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDatabase, type Database, type Tx } from "../index.ts";
import { PdfBaselineError, verifyPdfBaseline } from "../pdf-prerequisites-catalog.ts";
import {
  createMigratedDb,
  dropDb,
  needEnv,
  ownerExec,
  urlForDb,
} from "./disposable-baseline-fixtures.ts";

const ids = { newId: randomUUID };
const suffix = randomUUID().slice(0, 8);

const DB_0078 = `eyadex_d_cat_0078_${suffix}`;
const DB_0077 = `eyadex_d_cat_0077_${suffix}`;
const DB_0076 = `eyadex_d_cat_0076_${suffix}`;

function openAppDb(dbName: string): Database {
  return createDatabase({
    url: urlForDb(needEnv("EYADEX_TEST_APP_URL"), dbName),
    role: "eyadex_app",
    ids,
    maxConnections: 2,
    transactionTimeoutMs: 5_000,
    connectTimeoutSeconds: 2,
  });
}

async function expectBaselineError(run: () => Promise<void>, label: string): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(PdfBaselineError);
  expect((caught as Error).message, label).toBe("pdf_baseline_invalid");
  expect((caught as Error).cause, label).toBeUndefined();
}

describe("verifyPdfBaseline against disposable migrated databases", () => {
  let db0078: Database;
  let db0077: Database;
  let db0076: Database;

  beforeAll(() => {
    createMigratedDb(DB_0078, "0078");
    createMigratedDb(DB_0077, "0077");
    createMigratedDb(DB_0076, "0076");
    db0078 = openAppDb(DB_0078);
    db0077 = openAppDb(DB_0077);
    db0076 = openAppDb(DB_0076);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([db0078?.close(), db0077?.close(), db0076?.close()]);
    dropDb(DB_0078);
    dropDb(DB_0077);
    dropDb(DB_0076);
  }, 30_000);

  it("passes on a valid 0078 baseline with eight catalogue-only SELECTs and zero tenant reads", async () => {
    let executed = 0;
    await db0078.withNoTenant(async (tx) => {
      const wrapped = {
        execute: async (query: Parameters<Tx["execute"]>[0]) => {
          executed += 1;
          return tx.execute(query);
        },
      } as unknown as Tx;
      await expect(verifyPdfBaseline(wrapped)).resolves.toBeUndefined();
    });
    expect(executed).toBe(8);
  });

  it("rejects a pre-ledger 0076 database with PdfBaselineError", async () => {
    await db0076.withNoTenant((tx) => expectBaselineError(() => verifyPdfBaseline(tx), "0076"));
  });

  it("rejects a 0077-only database with PdfBaselineError", async () => {
    await db0077.withNoTenant((tx) => expectBaselineError(() => verifyPdfBaseline(tx), "0077"));
  });

  it("rejects drift on forced RLS, trigger, and grant in an isolated 0078 database", async () => {
    const mutations: readonly [string, string, string][] = [
      [
        "ALTER TABLE public.invoice_pdf_jobs NO FORCE ROW LEVEL SECURITY;",
        "ALTER TABLE public.invoice_pdf_jobs FORCE ROW LEVEL SECURITY;",
        "no-force-rls",
      ],
      [
        "ALTER TABLE public.invoice_pdf_jobs DISABLE TRIGGER invoice_pdf_job_clock;",
        "ALTER TABLE public.invoice_pdf_jobs ENABLE TRIGGER invoice_pdf_job_clock;",
        "disabled-trigger",
      ],
      [
        "GRANT DELETE ON public.invoice_pdf_jobs TO eyadex_app;",
        "REVOKE DELETE ON public.invoice_pdf_jobs FROM eyadex_app;",
        "app-delete-grant",
      ],
    ];
    for (const [applySql, revertSql, label] of mutations) {
      ownerExec(DB_0078, applySql);
      try {
        await db0078.withNoTenant((tx) => expectBaselineError(() => verifyPdfBaseline(tx), label));
      } finally {
        ownerExec(DB_0078, revertSql);
      }
    }
  });
});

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
const DB_NAME = `eyadex_d_cat_drift_${randomUUID().slice(0, 8)}`;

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

async function expectBaselineErrorAt(
  db: Database,
  expectedStatements: number,
  label: string,
): Promise<void> {
  let executed = 0;
  let caught: unknown;
  await db.withNoTenant(async (tx) => {
    const wrapped = {
      execute: async (query: Parameters<Tx["execute"]>[0]) => {
        executed += 1;
        return tx.execute(query);
      },
    } as unknown as Tx;
    try {
      await verifyPdfBaseline(wrapped);
    } catch (error) {
      caught = error;
    }
  });
  expect(caught, label).toBeInstanceOf(PdfBaselineError);
  expect((caught as Error).message, label).toBe("pdf_baseline_invalid");
  expect((caught as Error).cause, label).toBeUndefined();
  expect(executed, `${label}: statement count`).toBe(expectedStatements);
}

const RESTORE_RETENTION_POLICY = `
DROP POLICY retention ON public.invoice_pdf_jobs;
CREATE POLICY retention ON public.invoice_pdf_jobs TO eyadex_pdf_retention
  USING (clinic_id = NULLIF(current_setting('app.clinic_id', true), '')::uuid);`;

describe("verifyPdfBaseline single-comparison drift (issue #248)", () => {
  let db: Database;

  beforeAll(() => {
    createMigratedDb(DB_NAME, "0078");
    db = openAppDb(DB_NAME);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
    dropDb(DB_NAME);
  }, 30_000);

  async function assertDrift(
    applySql: string,
    revertSql: string,
    expectedStatements: number,
    label: string,
  ): Promise<void> {
    ownerExec(DB_NAME, applySql);
    try {
      await expectBaselineErrorAt(db, expectedStatements, label);
    } finally {
      ownerExec(DB_NAME, revertSql);
    }
    await db.withNoTenant((tx) => expect(verifyPdfBaseline(tx)).resolves.toBeUndefined());
  }

  it("D22: rejects a ledger policy whose command is DELETE instead of ALL", async () => {
    await assertDrift(
      `DROP POLICY retention ON public.invoice_pdf_jobs;
       CREATE POLICY retention ON public.invoice_pdf_jobs FOR DELETE TO eyadex_pdf_retention
         USING (clinic_id = NULLIF(current_setting('app.clinic_id', true), '')::uuid);`,
      RESTORE_RETENTION_POLICY,
      3,
      "D22-polcmd",
    );
  });

  it("D23: rejects a ledger policy recreated as RESTRICTIVE", async () => {
    await assertDrift(
      `DROP POLICY retention ON public.invoice_pdf_jobs;
       CREATE POLICY retention ON public.invoice_pdf_jobs AS RESTRICTIVE FOR ALL TO eyadex_pdf_retention
         USING (clinic_id = NULLIF(current_setting('app.clinic_id', true), '')::uuid);`,
      RESTORE_RETENTION_POLICY,
      3,
      "D23-polpermissive",
    );
  });

  it("D25: rejects a capacity function owner role that can log in", async () => {
    await assertDrift(
      "ALTER ROLE eyadex_pdf_capacity LOGIN;",
      "ALTER ROLE eyadex_pdf_capacity NOLOGIN;",
      6,
      "D25-rolcanlogin",
    );
  });

  // This comparison cannot be weakened on its own: every role inherits a privilege granted to
  // PUBLIC, so the four named roles fail with it. The test pins the behaviour, and the comparison
  // is covered by theirs.
  it("D32: rejects a PUBLIC grant on invoice_pdf_capacity", async () => {
    await assertDrift(
      "GRANT SELECT ON public.invoice_pdf_capacity TO PUBLIC;",
      "REVOKE SELECT ON public.invoice_pdf_capacity FROM PUBLIC;",
      8,
      "D32-public-capacity-grant",
    );
  });
});

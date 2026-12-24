import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bootWorker } from "../main.ts";
import { PdfPrerequisiteError } from "../invoice-pdfs/rendering/pdf-runtime-prerequisites.ts";
import {
  createTempDb,
  dbUrlFor,
  dropTempDb,
  listSqlFilesThrough,
  ownerOnDb,
  runSqlBatch,
  testDbUrls,
  validPdfEnv,
} from "../invoice-pdfs/__tests__/pdf-runtime-fixtures.ts";
import { validWorkerEnv } from "./worker-lifecycle-fixtures.ts";

const baselineDb = `eyadex_pdf_0076_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
let ownerUrl: string;
let appUrl: string;
let platformUrl: string;
let dispatcherUrl: string;

function runtimeSessions(): number {
  const count = ownerOnDb(
    ownerUrl,
    `SELECT count(*) FROM pg_stat_activity` +
      ` WHERE datname = '${baselineDb}'` +
      ` AND usename IN ('eyadex_app', 'eyadex_platform', 'eyadex_dispatcher');`,
  );
  return Number(count);
}

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return validWorkerEnv({
    DATABASE_URL: appUrl,
    PLATFORM_DATABASE_URL: platformUrl,
    DISPATCHER_DATABASE_URL: dispatcherUrl,
    WORKER_HOST: "127.0.0.1",
    WORKER_PORT: "3002",
    ...overrides,
  });
}

beforeAll(() => {
  const urls = testDbUrls();
  ownerUrl = dbUrlFor(urls.owner, baselineDb);
  appUrl = dbUrlFor(urls.app, baselineDb);
  platformUrl = dbUrlFor(urls.platform, baselineDb);
  dispatcherUrl = dbUrlFor(urls.dispatcher, baselineDb);
  createTempDb(baselineDb);
  runSqlBatch(ownerUrl, listSqlFilesThrough("0076"));
});

afterAll(() => {
  dropTempDb(baselineDb);
});

describe("worker baseline 0076 compatibility (A1)", () => {
  it("confirms 0076 has no invoice PDF tables or purge function", () => {
    const tables = ownerOnDb(
      ownerUrl,
      `SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace` +
        ` WHERE n.nspname = 'public' AND c.relname IN ('invoice_pdf_jobs', 'invoice_pdf_upload_attempts', 'invoice_pdf_artifacts');`,
    );
    const fn = ownerOnDb(
      ownerUrl,
      `SELECT COALESCE(to_regprocedure('public.purge_invoice_pdf_evidence()')::text, '');`,
    );
    expect(tables).toBe("0");
    expect(fn).toBe("");
  });

  it.each([undefined, "", "false"])(
    "boots cleanly on 0076 with INVOICE_PDFS_ENABLED=%s and leaks zero runtime sessions",
    async (value) => {
      const env = baseEnv();
      if (value === undefined) delete env["INVOICE_PDFS_ENABLED"];
      else env["INVOICE_PDFS_ENABLED"] = value;

      const app = await bootWorker(env, { useProcessExit: false, port: 0 });
      try {
        const address = app.getHttpServer().address() as { port: number };
        const health = await fetch(`http://127.0.0.1:${address.port}/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ status: "ok" });

        const ready = await fetch(`http://127.0.0.1:${address.port}/health/ready`);
        expect(ready.status).toBe(200);
        const body = (await ready.json()) as { status: string; pools: Record<string, string> };
        expect(body).toEqual({
          status: "ok",
          pools: { app: "up", dispatcher: "up", platform: "up" },
        });
        expect("invoicePdf" in body.pools).toBe(false);
      } finally {
        await app.close();
      }

      expect(runtimeSessions()).toBe(0);
    },
  );

  it("refuses enabled boot on 0076 with PdfPrerequisiteError(database) and leaks zero sessions", async () => {
    const env = baseEnv(validPdfEnv());
    let caught: unknown;
    try {
      await bootWorker(env, { useProcessExit: false, port: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PdfPrerequisiteError);
    expect((caught as PdfPrerequisiteError).stage).toBe("database");
    expect((caught as Error).message).toBe("pdf_prerequisite_failed");
    expect(runtimeSessions()).toBe(0);
  });
});

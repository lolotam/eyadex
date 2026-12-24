import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, createDispatcherOutbox } from "@eyadex/db";

import { verifyPdfDatabase } from "../persistence/pg-pdf-prerequisites.ts";
import { PdfPrerequisiteError } from "../rendering/pdf-runtime-prerequisites.ts";
import {
  createDbRole,
  createTempDb,
  dbUrlFor,
  dropDbRole,
  dropTempDb,
  listSqlFilesThrough,
  ownerOnDb,
  runSqlBatch,
  runSqlFile,
  testDbUrls,
} from "./pdf-runtime-fixtures.ts";

const ids = { newId: randomUUID };
const suffix = randomUUID().slice(0, 8);
const cloneDbName = `eyadex_p4b3d_neg_${suffix}`;
const ownerRoleName = `eyadex_p4b3d_own_${suffix}`;

async function expectDbPrerequisiteFailure(fn: () => Promise<void>, label: string): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(PdfPrerequisiteError);
  const err = caught as PdfPrerequisiteError;
  expect(err.stage, label).toBe("database");
  expect(err.message, label).toBe("pdf_prerequisite_failed");
}

function openDbPools(dbName: string) {
  const base = testDbUrls();
  const urls = {
    app: dbUrlFor(base.app, dbName),
    platform: dbUrlFor(base.platform, dbName),
    dispatcher: dbUrlFor(base.dispatcher, dbName),
  };
  const app = createDatabase({
    url: urls.app,
    role: "eyadex_app",
    ids,
    maxConnections: 2,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
  const platform = createDatabase({
    url: urls.platform,
    role: "eyadex_platform",
    ids,
    maxConnections: 1,
    transactionTimeoutMs: 4_000,
    connectTimeoutSeconds: 2,
  });
  const dispatcher = createDispatcherOutbox({ url: urls.dispatcher });
  return { app, platform, dispatcher, urls };
}

async function withDbPools<T>(
  dbName: string,
  fn: (
    app: ReturnType<typeof createDatabase>,
    platform: ReturnType<typeof createDatabase>,
    dispatcher: ReturnType<typeof createDispatcherOutbox>,
    urls: { app: string; platform: string; dispatcher: string },
  ) => Promise<T>,
): Promise<T> {
  const { app, platform, dispatcher, urls } = openDbPools(dbName);
  try {
    return await fn(app, platform, dispatcher, urls);
  } finally {
    await Promise.allSettled([app.close(), platform.close(), dispatcher.close()]);
  }
}

describe("verifyPdfDatabase negative baseline checks", () => {
  let cloneOwnerUrl = "";
  let cloneApp: ReturnType<typeof createDatabase> | undefined;
  let clonePlatform: ReturnType<typeof createDatabase> | undefined;
  let cloneDispatcher: ReturnType<typeof createDispatcherOutbox> | undefined;
  let cloneUrls: { app: string; platform: string; dispatcher: string } | undefined;

  function requireClone() {
    if (!cloneApp || !clonePlatform || !cloneDispatcher || !cloneUrls) {
      throw new Error("clone database pools were not initialized");
    }
    return { app: cloneApp, platform: clonePlatform, dispatcher: cloneDispatcher, urls: cloneUrls };
  }

  async function withMutation(applySql: string, revertSql: string, label: string): Promise<void> {
    const clone = requireClone();
    ownerOnDb(cloneOwnerUrl, applySql);
    try {
      await expectDbPrerequisiteFailure(
        () => verifyPdfDatabase(clone.app, clone.platform, clone.dispatcher, clone.urls),
        label,
      );
    } finally {
      ownerOnDb(cloneOwnerUrl, revertSql);
    }
  }

  beforeAll(() => {
    const base = testDbUrls();
    createTempDb(cloneDbName);
    cloneOwnerUrl = dbUrlFor(base.owner, cloneDbName);
    runSqlBatch(cloneOwnerUrl, listSqlFilesThrough("0078"));
    createDbRole(ownerRoleName);
    const pools = openDbPools(cloneDbName);
    cloneApp = pools.app;
    clonePlatform = pools.platform;
    cloneDispatcher = pools.dispatcher;
    cloneUrls = pools.urls;
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([cloneApp?.close(), clonePlatform?.close(), cloneDispatcher?.close()]);
    dropTempDb(cloneDbName);
    dropDbRole(ownerRoleName);
  });

  it("A1.5 rejects 0076-only and 0077-only databases cleanly with PdfPrerequisiteError('database')", async () => {
    const base = testDbUrls();
    const dbName = `eyadex_p4b3d_0076_77_${suffix}`;
    createTempDb(dbName);
    try {
      const tempOwnerUrl = dbUrlFor(base.owner, dbName);
      runSqlBatch(tempOwnerUrl, listSqlFilesThrough("0076"));
      await withDbPools(dbName, (app, platform, dispatcher, urls) =>
        expectDbPrerequisiteFailure(
          () => verifyPdfDatabase(app, platform, dispatcher, urls),
          "baseline-0076",
        ),
      );
      const file0077 = listSqlFilesThrough("0077").at(-1)!;
      runSqlFile(tempOwnerUrl, file0077);
      await withDbPools(dbName, (app, platform, dispatcher, urls) =>
        expectDbPrerequisiteFailure(
          () => verifyPdfDatabase(app, platform, dispatcher, urls),
          "baseline-0077",
        ),
      );
    } finally {
      dropTempDb(dbName);
    }
  }, 60_000);

  it("A1.6 rejects each disabled 0078 trigger and a rebound trigger function", async () => {
    const triggers0078: readonly [string, string][] = [
      ["invoice_pdf_jobs", "invoice_pdf_job_clock"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_clock"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_clock"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_upload_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_cleanup_guard"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_lifecycle"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_lifecycle"],
    ];
    for (const [table, trigger] of triggers0078) {
      await withMutation(
        `ALTER TABLE public.${table} DISABLE TRIGGER ${trigger};`,
        `ALTER TABLE public.${table} ENABLE TRIGGER ${trigger};`,
        `disabled-${trigger}`,
      );
    }
    await withMutation(
      `DROP TRIGGER invoice_pdf_job_clock ON public.invoice_pdf_jobs;
       CREATE TRIGGER invoice_pdf_job_clock BEFORE INSERT OR UPDATE ON public.invoice_pdf_jobs
         FOR EACH ROW EXECUTE FUNCTION public.invoice_pdf_job_guard();`,
      `DROP TRIGGER invoice_pdf_job_clock ON public.invoice_pdf_jobs;
       CREATE TRIGGER invoice_pdf_job_clock BEFORE INSERT OR UPDATE ON public.invoice_pdf_jobs
         FOR EACH ROW EXECUTE FUNCTION public.invoice_pdf_job_clock();`,
      "rebound-invoice_pdf_job_clock",
    );
  });

  it("A1.6 rejects disabled 0077 guard triggers", async () => {
    const triggers0077: readonly [string, string][] = [
      ["clinics", "clinics_pdf_display_revision"],
      ["invoice_pdf_jobs", "invoice_pdf_capacity_change"],
      ["invoice_pdf_jobs", "invoice_pdf_job_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_guard"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_deleted"],
    ];
    for (const [table, trigger] of triggers0077) {
      await withMutation(
        `ALTER TABLE public.${table} DISABLE TRIGGER ${trigger};`,
        `ALTER TABLE public.${table} ENABLE TRIGGER ${trigger};`,
        `disabled-${trigger}`,
      );
    }
  });

  it("A1.6 rejects writable pdf_display_revision, revoked status UPDATE, app DELETE, disabled RLS, missing retention policy, and failing dispatcher ping", async () => {
    await withMutation(
      `GRANT UPDATE (pdf_display_revision) ON public.clinics TO eyadex_app;`,
      `REVOKE UPDATE (pdf_display_revision) ON public.clinics FROM eyadex_app;`,
      "app-update-pdf_display_revision",
    );
    await withMutation(
      `REVOKE UPDATE (status) ON public.invoice_pdf_jobs FROM eyadex_app;`,
      `GRANT UPDATE (status) ON public.invoice_pdf_jobs TO eyadex_app;`,
      "revoke-app-update-status",
    );
    await withMutation(
      `GRANT DELETE ON public.invoice_pdf_jobs TO eyadex_app;`,
      `REVOKE DELETE ON public.invoice_pdf_jobs FROM eyadex_app;`,
      "app-delete-invoice_pdf_jobs",
    );
    await withMutation(
      `ALTER TABLE public.invoice_pdf_jobs NO FORCE ROW LEVEL SECURITY;`,
      `ALTER TABLE public.invoice_pdf_jobs FORCE ROW LEVEL SECURITY;`,
      "no-force-rls",
    );
    await withMutation(
      `DROP POLICY retention ON public.invoice_pdf_jobs;`,
      `CREATE POLICY retention ON public.invoice_pdf_jobs TO eyadex_pdf_retention
         USING (clinic_id = NULLIF(current_setting('app.clinic_id', true), '')::uuid);`,
      "missing-retention-policy",
    );
    const clone = requireClone();
    await expectDbPrerequisiteFailure(
      () =>
        verifyPdfDatabase(
          clone.app,
          clone.platform,
          { ping: async () => Promise.reject(new Error("down")) },
          clone.urls,
        ),
      "failing-dispatcher-ping",
    );
  });

  it("A1.6 rejects weakened tenant policy expression", async () => {
    const cond = `clinic_id = NULLIF(current_setting('app.clinic_id', true), '')::uuid`;
    await withMutation(
      `DROP POLICY tenant ON public.invoice_pdf_jobs; CREATE POLICY tenant ON public.invoice_pdf_jobs TO eyadex_app USING (true) WITH CHECK (${cond});`,
      `DROP POLICY tenant ON public.invoice_pdf_jobs; CREATE POLICY tenant ON public.invoice_pdf_jobs TO eyadex_app USING (${cond}) WITH CHECK (${cond});`,
      "weakened-tenant-using",
    );
    await withMutation(
      `DROP POLICY tenant ON public.invoice_pdf_jobs; CREATE POLICY tenant ON public.invoice_pdf_jobs TO eyadex_app USING (${cond}) WITH CHECK (true);`,
      `DROP POLICY tenant ON public.invoice_pdf_jobs; CREATE POLICY tenant ON public.invoice_pdf_jobs TO eyadex_app USING (${cond}) WITH CHECK (${cond});`,
      "weakened-tenant-with-check",
    );
  });

  it("A1.6 rejects non-app INSERT grant on ledger table", async () => {
    await withMutation(
      `GRANT INSERT ON public.invoice_pdf_artifacts TO eyadex_auth;`,
      `REVOKE INSERT ON public.invoice_pdf_artifacts FROM eyadex_auth;`,
      "non-app-insert-grant",
    );
  });

  it("A1.6 rejects purge_invoice_pdf_evidence grant drift, wrong owner role, or missing function", async () => {
    await withMutation(
      `REVOKE EXECUTE ON FUNCTION public.purge_invoice_pdf_evidence() FROM eyadex_dispatcher;`,
      `GRANT EXECUTE ON FUNCTION public.purge_invoice_pdf_evidence() TO eyadex_dispatcher;`,
      "revoke-dispatcher-exec",
    );
    await withMutation(
      `GRANT EXECUTE ON FUNCTION public.purge_invoice_pdf_evidence() TO eyadex_app;`,
      `REVOKE EXECUTE ON FUNCTION public.purge_invoice_pdf_evidence() FROM eyadex_app;`,
      "grant-app-exec",
    );
    await withMutation(
      `GRANT EXECUTE ON FUNCTION public.purge_invoice_pdf_evidence() TO PUBLIC;`,
      `REVOKE EXECUTE ON FUNCTION public.purge_invoice_pdf_evidence() FROM PUBLIC;`,
      "grant-public-exec",
    );
    await withMutation(
      `ALTER FUNCTION public.purge_invoice_pdf_evidence() OWNER TO "${ownerRoleName}";`,
      `ALTER FUNCTION public.purge_invoice_pdf_evidence() OWNER TO eyadex_pdf_retention;`,
      "wrong-purge-owner",
    );
    const clone = requireClone();
    ownerOnDb(cloneOwnerUrl, `DROP FUNCTION public.purge_invoice_pdf_evidence();`);
    await expectDbPrerequisiteFailure(
      () => verifyPdfDatabase(clone.app, clone.platform, clone.dispatcher, clone.urls),
      "missing-purge-function",
    );
  });
});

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
  const cfg = { ids, transactionTimeoutMs: 4_000, connectTimeoutSeconds: 2 };
  return {
    app: createDatabase({ url: urls.app, role: "eyadex_app", maxConnections: 2, ...cfg }),
    platform: createDatabase({
      url: urls.platform,
      role: "eyadex_platform",
      maxConnections: 1,
      ...cfg,
    }),
    dispatcher: createDispatcherOutbox({ url: urls.dispatcher }),
    urls,
  };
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

  async function withMutations(items: readonly [string, string, string][]): Promise<void> {
    for (const [on, off, label] of items) await withMutation(on, off, label);
  }

  async function withDisabledTriggers(triggers: readonly [string, string][]): Promise<void> {
    for (const [table, trigger] of triggers) {
      await withMutation(
        `ALTER TABLE public.${table} DISABLE TRIGGER ${trigger};`,
        `ALTER TABLE public.${table} ENABLE TRIGGER ${trigger};`,
        `disabled-${trigger}`,
      );
    }
  }

  const tenantCond = `clinic_id = NULLIF(current_setting('app.clinic_id', true), '')::uuid`;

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
    await withDisabledTriggers([
      ["invoice_pdf_jobs", "invoice_pdf_job_clock"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_clock"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_clock"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_upload_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_cleanup_guard"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_lifecycle"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_lifecycle"],
    ]);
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
    await withDisabledTriggers([
      ["clinics", "clinics_pdf_display_revision"],
      ["invoice_pdf_jobs", "invoice_pdf_capacity_change"],
      ["invoice_pdf_jobs", "invoice_pdf_job_guard"],
      ["invoice_pdf_upload_attempts", "invoice_pdf_upload_guard"],
      ["invoice_pdf_artifacts", "invoice_pdf_artifact_deleted"],
    ]);
  });

  it("A1.6 rejects writable pdf_display_revision, revoked status UPDATE, app DELETE, disabled RLS, missing retention policy, and failing dispatcher ping", async () => {
    const g = (priv: string, tbl: string, to: string, label: string): [string, string, string] => [
      `GRANT ${priv} ON public.${tbl} TO ${to};`,
      `REVOKE ${priv} ON public.${tbl} FROM ${to};`,
      label,
    ];
    const r = g("UPDATE (status)", "invoice_pdf_jobs", "eyadex_app", "revoke-app-update-status");
    const appRev = g(
      "UPDATE (pdf_display_revision)",
      "clinics",
      "eyadex_app",
      "app-update-pdf_display_revision",
    );
    await withMutations([
      appRev,
      [r[1], r[0], r[2]],
      g("DELETE", "invoice_pdf_jobs", "eyadex_app", "app-delete-invoice_pdf_jobs"),
      [
        "ALTER TABLE public.invoice_pdf_jobs NO FORCE ROW LEVEL SECURITY;",
        "ALTER TABLE public.invoice_pdf_jobs FORCE ROW LEVEL SECURITY;",
        "no-force-rls",
      ],
      [
        "DROP POLICY retention ON public.invoice_pdf_jobs;",
        `CREATE POLICY retention ON public.invoice_pdf_jobs TO eyadex_pdf_retention USING (${tenantCond});`,
        "missing-retention-policy",
      ],
    ]);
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

  it("A1.6 rejects unexpected column-level UPDATE grants on PDF tables", async () => {
    const grants: readonly [string, string, string, string][] = [
      ["status", "invoice_pdf_jobs", "eyadex_platform", "col-update-platform"],
      ["status", "invoice_pdf_jobs", "eyadex_pdf_retention", "col-update-retention"],
      ["admitted", "invoice_pdf_capacity", "eyadex_app", "col-update-capacity-app"],
    ];
    await withMutations(
      grants.map(([col, table, role, label]) => [
        `GRANT UPDATE (${col}) ON public.${table} TO ${role};`,
        `REVOKE UPDATE (${col}) ON public.${table} FROM ${role};`,
        label,
      ]),
    );
  });

  it("A1.6 rejects weakened tenant policy expression", async () => {
    const base = `DROP POLICY tenant ON public.invoice_pdf_jobs; CREATE POLICY tenant ON public.invoice_pdf_jobs TO eyadex_app`;
    const restore = `${base} USING (${tenantCond}) WITH CHECK (${tenantCond});`;
    await withMutations([
      [`${base} USING (true) WITH CHECK (${tenantCond});`, restore, "weakened-tenant-using"],
      [`${base} USING (${tenantCond}) WITH CHECK (true);`, restore, "weakened-tenant-with-check"],
    ]);
  });

  it("A1.6 rejects non-app INSERT grant on ledger table", async () => {
    await withMutation(
      "GRANT INSERT ON public.invoice_pdf_artifacts TO eyadex_auth;",
      "REVOKE INSERT ON public.invoice_pdf_artifacts FROM eyadex_auth;",
      "non-app-insert-grant",
    );
  });

  it("A1.6 rejects purge_invoice_pdf_evidence grant drift, wrong owner role, or missing function", async () => {
    const fn = "public.purge_invoice_pdf_evidence()";
    const ex = (v: string, p: string, r: string) => `${v} EXECUTE ON FUNCTION ${fn} ${p} ${r};`;
    const own = (r: string) => `ALTER FUNCTION ${fn} OWNER TO ${r};`;
    await withMutations([
      [
        ex("REVOKE", "FROM", "eyadex_dispatcher"),
        ex("GRANT", "TO", "eyadex_dispatcher"),
        "revoke-dispatcher-exec",
      ],
      [ex("GRANT", "TO", "eyadex_app"), ex("REVOKE", "FROM", "eyadex_app"), "grant-app-exec"],
      [ex("GRANT", "TO", "PUBLIC"), ex("REVOKE", "FROM", "PUBLIC"), "grant-public-exec"],
      [own(`"${ownerRoleName}"`), own("eyadex_pdf_retention"), "wrong-purge-owner"],
    ]);
    const fnDef = ownerOnDb(cloneOwnerUrl, `SELECT pg_get_functiondef('${fn}'::regprocedure);`);
    const clone = requireClone();
    ownerOnDb(cloneOwnerUrl, `DROP FUNCTION ${fn};`);
    try {
      await expectDbPrerequisiteFailure(
        () => verifyPdfDatabase(clone.app, clone.platform, clone.dispatcher, clone.urls),
        "missing-purge-function",
      );
    } finally {
      ownerOnDb(
        cloneOwnerUrl,
        `${fnDef}; ALTER FUNCTION ${fn} OWNER TO eyadex_pdf_retention; REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${fn} TO eyadex_dispatcher;`,
      );
    }
  });
});

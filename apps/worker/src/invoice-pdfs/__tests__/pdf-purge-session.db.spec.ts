import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDispatcherOutbox, DatabaseError, type DispatcherOutbox } from "@eyadex/db";

import {
  cancelSyntheticActiveJobs,
  dispatcherSql,
  dispatcherUrl,
  owner,
  ownerJson,
  q,
  seedPurgeClinic,
  seedTerminalChains,
  survivingIds,
  urls,
} from "./pdf-purge-fixtures.ts";

let outbox: DispatcherOutbox;

const PROBE_EVENT = "purge_test.session_probe";
const old = "clock_timestamp() - interval '10 days'";

function installProbeTrigger(): void {
  owner(`CREATE OR REPLACE FUNCTION p4b3c_test_session_probe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.event_type = '${PROBE_EVENT}' THEN
        NEW.payload := NEW.payload || jsonb_build_object(
          'pid', pg_backend_pid(),
          'clean', NULLIF(current_setting('app.clinic_id', true), '') IS NULL
        );
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS p4b3c_test_session_probe ON outbox_events;
    CREATE TRIGGER p4b3c_test_session_probe BEFORE UPDATE ON outbox_events
      FOR EACH ROW EXECUTE FUNCTION p4b3c_test_session_probe();`);
}

function clearProbeTrigger(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3c_test_session_probe ON outbox_events;
    DROP FUNCTION IF EXISTS p4b3c_test_session_probe();`);
}

function installDeleteFaultTrigger(clinicId: string, jobId: string): void {
  owner(`CREATE OR REPLACE FUNCTION p4b3c_test_job_delete_fault() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.clinic_id = ${q(clinicId)}::uuid AND OLD.id = ${q(jobId)}::uuid THEN
        RAISE EXCEPTION 'p4b3c_test_fault';
      END IF;
      RETURN OLD;
    END $$;
    DROP TRIGGER IF EXISTS p4b3c_test_job_delete_fault ON invoice_pdf_jobs;
    CREATE TRIGGER p4b3c_test_job_delete_fault BEFORE DELETE ON invoice_pdf_jobs
      FOR EACH ROW EXECUTE FUNCTION p4b3c_test_job_delete_fault();`);
}

function clearDeleteFaultTrigger(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3c_test_job_delete_fault ON invoice_pdf_jobs;
    DROP FUNCTION IF EXISTS p4b3c_test_job_delete_fault();`);
}

async function probePool(pool: DispatcherOutbox): Promise<{ pid: number; clean: boolean }> {
  const id = randomUUID();
  owner(`INSERT INTO outbox_events (id, clinic_id, event_type, payload, created_at)
    VALUES (${q(id)}, NULL, '${PROBE_EVENT}', '{}'::jsonb, now() - interval '1 hour');`);
  const claimed = await pool.claimNext([PROBE_EVENT], new Date(), async () => ({
    kind: "dispatched",
  }));
  expect(claimed?.event.id).toBe(id);
  const [row] = ownerJson<{ payload: { pid: number; clean: boolean } }[]>(
    `SELECT payload FROM outbox_events WHERE id=${q(id)}`,
  );
  owner(`DELETE FROM outbox_events WHERE id=${q(id)}`);
  return row!.payload;
}

beforeAll(() => {
  outbox = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
});

beforeEach(cancelSyntheticActiveJobs);

afterAll(async () => {
  clearProbeTrigger();
  clearDeleteFaultTrigger();
  cancelSyntheticActiveJobs();
  await outbox.close();
});

describe("invoice PDF purge session isolation and privileges (A10)", () => {
  it("scopes A then B then no clinic", async () => {
    const a = seedPurgeClinic();
    const b = seedPurgeClinic();
    const sharedJob = randomUUID();
    const sharedUpload = randomUUID();
    const sharedArtifact = randomUUID();

    seedTerminalChains(a.clinicId, a.invoiceId, [
      { jobId: sharedJob, uploadId: sharedUpload, artifactId: sharedArtifact, jobUpdatedAt: old },
    ]);
    seedTerminalChains(b.clinicId, b.invoiceId, [
      { jobId: sharedJob, uploadId: sharedUpload, artifactId: sharedArtifact, jobUpdatedAt: old },
    ]);

    await expect(outbox.purgeInvoicePdfEvidence(a.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(a.clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
    expect(survivingIds(b.clinicId)).toEqual({
      jobs: [sharedJob],
      uploads: [sharedUpload],
      artifacts: [sharedArtifact],
    });

    // Replenish A before purging B; B must leave A untouched.
    const a2 = seedTerminalChains(a.clinicId, a.invoiceId, [{ jobUpdatedAt: old }])[0]!;
    await expect(outbox.purgeInvoicePdfEvidence(b.clinicId)).resolves.toBeUndefined();
    expect(survivingIds(b.clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
    expect(survivingIds(a.clinicId)).toEqual({
      jobs: [a2.jobId],
      uploads: [a2.uploadId!],
      artifacts: [a2.artifactId!],
    });

    // Replenish B too; direct fresh dispatcher LOGIN with absent then empty setting removes nothing.
    const b2 = seedTerminalChains(b.clinicId, b.invoiceId, [{ jobUpdatedAt: old }])[0]!;
    const absent = dispatcherSql(`
      SELECT (current_setting('app.clinic_id', true) IS NULL)::text;
      SELECT public.purge_invoice_pdf_evidence();
    `);
    expect(absent.split(/\r?\n/)[0]).toBe("true");
    expect(survivingIds(a.clinicId).jobs).toEqual([a2.jobId]);
    expect(survivingIds(b.clinicId).jobs).toEqual([b2.jobId]);

    const empty = dispatcherSql(`
      SELECT set_config('app.clinic_id', '', true);
      SELECT public.purge_invoice_pdf_evidence();
    `);
    expect(empty.split(/\r?\n/)[0]).toBe("");
    expect(survivingIds(a.clinicId).jobs).toEqual([a2.jobId]);
    expect(survivingIds(b.clinicId).jobs).toEqual([b2.jobId]);
  });

  it("returns a clean backend after commit and rollback", async () => {
    installProbeTrigger();
    const pool = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
    try {
      const { clinicId, invoiceId } = seedPurgeClinic();
      seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }]);

      const before = await probePool(pool);
      expect(before.clean).toBe(true);

      await expect(pool.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
      const afterCommit = await probePool(pool);
      expect(afterCommit.pid).toBe(before.pid);
      expect(afterCommit.clean).toBe(true);

      // Force a rollback inside the purge and verify the same backend is still clean.
      const fault = seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }])[0]!;
      installDeleteFaultTrigger(clinicId, fault.jobId);
      try {
        await expect(pool.purgeInvoicePdfEvidence(clinicId)).rejects.toBeInstanceOf(DatabaseError);
        const afterRollback = await probePool(pool);
        expect(afterRollback.pid).toBe(before.pid);
        expect(afterRollback.clean).toBe(true);
      } finally {
        clearDeleteFaultTrigger();
      }
    } finally {
      clearProbeTrigger();
      await pool.close();
    }
  });

  it("rolls back earlier deletes on the last delete", async () => {
    installProbeTrigger();
    const pool = createDispatcherOutbox({ url: dispatcherUrl(), maxConnections: 1 });
    try {
      const { clinicId, invoiceId } = seedPurgeClinic();
      const chain = seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }])[0]!;
      const before = await probePool(pool);
      expect(before.clean).toBe(true);

      installDeleteFaultTrigger(clinicId, chain.jobId);
      try {
        const failure = await pool.purgeInvoicePdfEvidence(clinicId).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(DatabaseError);
        expect((failure as DatabaseError).code).toBe("P0001");
        expect(survivingIds(clinicId)).toEqual({
          jobs: [chain.jobId],
          uploads: [chain.uploadId!],
          artifacts: [chain.artifactId!],
        });
        const after = await probePool(pool);
        expect(after.pid).toBe(before.pid);
        expect(after.clean).toBe(true);
      } finally {
        clearDeleteFaultTrigger();
      }

      await expect(pool.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
      expect(survivingIds(clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });
    } finally {
      clearProbeTrigger();
      await pool.close();
    }
  });

  it("keeps the dispatcher off all three tables", async () => {
    const { clinicId, invoiceId } = seedPurgeClinic();
    const chain = seedTerminalChains(clinicId, invoiceId, [{ jobUpdatedAt: old }])[0]!;

    // Wrong login role fails the dispatcher open check before purge.
    const appAsDispatcher = createDispatcherOutbox({ url: urls().app, maxConnections: 1 });
    try {
      await expect(appAsDispatcher.purgeInvoicePdfEvidence(clinicId)).rejects.toThrow(
        /eyadex_dispatcher/,
      );
      expect(survivingIds(clinicId).jobs).toEqual([chain.jobId]);
    } finally {
      await appAsDispatcher.close();
    }

    await expect(outbox.purgeInvoicePdfEvidence(clinicId)).resolves.toBeUndefined();
    expect(survivingIds(clinicId)).toEqual({ jobs: [], uploads: [], artifacts: [] });

    const tables = ["invoice_pdf_jobs", "invoice_pdf_upload_attempts", "invoice_pdf_artifacts"];
    for (const table of tables) {
      for (const role of ["eyadex_app", "eyadex_dispatcher", "eyadex_auth", "eyadex_platform"]) {
        expect(
          owner(`SELECT has_table_privilege(${q(role)}, ${q(`public.${table}`)}, 'DELETE')::text`),
          `${role} DELETE on ${table}`,
        ).toBe("false");
      }
      for (const role of ["eyadex_dispatcher", "eyadex_auth", "eyadex_platform"]) {
        expect(
          owner(
            `SELECT (has_table_privilege(${q(role)}, ${q(`public.${table}`)}, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               OR has_any_column_privilege(${q(role)}, ${q(`public.${table}`)}, 'SELECT,INSERT,UPDATE,REFERENCES'))::text`,
          ),
          `${role} access on ${table}`,
        ).toBe("false");
      }
    }

    // Function metadata and execute grants.
    const [fn] = ownerJson<
      { prosecdef: boolean; owner: string; proconfig: string[] | null }[]
    >(`SELECT p.prosecdef, r.rolname AS owner, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'public' AND p.proname = 'purge_invoice_pdf_evidence'`);
    expect(fn).toMatchObject({
      prosecdef: true,
      owner: "eyadex_pdf_retention",
      proconfig: ["search_path=pg_catalog"],
    });
    const fnPriv = (role: string) =>
      owner(
        `SELECT has_function_privilege(${q(role)}, 'public.purge_invoice_pdf_evidence()', 'EXECUTE')::text`,
      );
    expect(fnPriv("public")).toBe("false");
    expect(fnPriv("eyadex_dispatcher")).toBe("true");
    for (const role of ["eyadex_app", "eyadex_auth", "eyadex_platform"]) {
      expect(fnPriv(role), `${role} EXECUTE`).toBe("false");
    }

    // Owner role isolation, forced RLS, and retention policies.
    const [roleFacts] = ownerJson<{ ok: boolean }[]>(`
      SELECT (NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
        AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication
        AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r.oid OR m.member = r.oid)) AS ok
      FROM pg_roles r WHERE r.rolname = 'eyadex_pdf_retention'`);
    expect(roleFacts?.ok).toBe(true);
    for (const table of tables) {
      expect(
        owner(`SELECT (has_table_privilege('eyadex_pdf_retention', ${q(`public.${table}`)}, 'SELECT')
          AND has_table_privilege('eyadex_pdf_retention', ${q(`public.${table}`)}, 'DELETE')
          AND NOT has_table_privilege('eyadex_pdf_retention', ${q(`public.${table}`)}, 'INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER'))::text`),
      ).toBe("true");
    }
    expect(
      owner(
        `SELECT count(*) FROM pg_class WHERE relname IN ('invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts') AND relrowsecurity AND relforcerowsecurity`,
      ),
    ).toBe("3");
    expect(
      owner(
        `SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts') AND policyname = 'retention' AND roles = '{eyadex_pdf_retention}'`,
      ),
    ).toBe("3");
  });
});

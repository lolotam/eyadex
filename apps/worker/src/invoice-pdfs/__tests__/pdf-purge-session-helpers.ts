import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { DispatcherOutbox } from "@eyadex/db";

import { owner, ownerJson, q } from "./pdf-purge-fixtures.ts";

export const PROBE_EVENT = "purge_test.session_probe";

export function installProbeTrigger(): void {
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

export function clearProbeTrigger(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3c_test_session_probe ON outbox_events;
    DROP FUNCTION IF EXISTS p4b3c_test_session_probe();`);
}

export function cleanupProbeEvents(): void {
  owner(`DELETE FROM outbox_events WHERE event_type = '${PROBE_EVENT}'`);
}

export function installDeleteFaultTrigger(clinicId: string, jobId: string): void {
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

export function clearDeleteFaultTrigger(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3c_test_job_delete_fault ON invoice_pdf_jobs;
    DROP FUNCTION IF EXISTS p4b3c_test_job_delete_fault();`);
}

export async function probePool(pool: DispatcherOutbox): Promise<{ pid: number; clean: boolean }> {
  const id = randomUUID();
  owner(`INSERT INTO outbox_events (id, clinic_id, event_type, payload, created_at)
    VALUES (${q(id)}, NULL, '${PROBE_EVENT}', '{}'::jsonb, now() - interval '1 hour');`);
  try {
    const claimed = await pool.claimNext([PROBE_EVENT], new Date(), async () => ({
      kind: "dispatched",
    }));
    expect(claimed?.event.id).toBe(id);
    const [row] = ownerJson<{ payload: { pid: number; clean: boolean } }[]>(
      `SELECT payload FROM outbox_events WHERE id=${q(id)}`,
    );
    return row!.payload;
  } finally {
    owner(`DELETE FROM outbox_events WHERE id=${q(id)}`);
  }
}

export interface PurgeCatalogFacts {
  readonly deletePrivs: {
    readonly role: string;
    readonly table: string;
    readonly allowed: boolean;
  }[];
  readonly nonAppAccess: {
    readonly role: string;
    readonly table: string;
    readonly allowed: boolean;
  }[];
  readonly fn: {
    readonly prosecdef: boolean;
    readonly owner: string;
    readonly proconfig: string[] | null;
  };
  readonly fnPrivs: { readonly role: string; readonly allowed: boolean }[];
  readonly retentionRoleOk: boolean;
  readonly retentionTablePrivs: { readonly table: string; readonly ok: boolean }[];
  readonly forcedRlsCount: number;
  readonly retentionPolicyCount: number;
}

/** Reads all catalog privilege, role, RLS and policy checks for A10 in one owner query. */
export function readPurgeCatalogFacts(): PurgeCatalogFacts {
  const [facts] = ownerJson<PurgeCatalogFacts[]>(`
    SELECT
      (SELECT json_agg(json_build_object('role', r, 'table', t, 'allowed',
          has_table_privilege(r, 'public.' || t, 'DELETE')) ORDER BY t, r)
       FROM unnest(ARRAY['invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts']) AS t
       CROSS JOIN unnest(ARRAY['eyadex_app','eyadex_dispatcher','eyadex_auth','eyadex_platform']) AS r
      ) AS "deletePrivs",
      (SELECT json_agg(json_build_object('role', r, 'table', t, 'allowed',
          has_table_privilege(r, 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(r, 'public.' || t, 'SELECT,INSERT,UPDATE,REFERENCES')) ORDER BY t, r)
       FROM unnest(ARRAY['invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts']) AS t
       CROSS JOIN unnest(ARRAY['eyadex_dispatcher','eyadex_auth','eyadex_platform']) AS r
      ) AS "nonAppAccess",
      (SELECT json_build_object('prosecdef', p.prosecdef, 'owner', r.rolname, 'proconfig', p.proconfig)
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_roles r ON r.oid = p.proowner
       WHERE n.nspname = 'public' AND p.proname = 'purge_invoice_pdf_evidence'
      ) AS fn,
      (SELECT json_agg(json_build_object('role', r, 'allowed',
          has_function_privilege(r, 'public.purge_invoice_pdf_evidence()', 'EXECUTE')) ORDER BY r)
       FROM unnest(ARRAY['public','eyadex_dispatcher','eyadex_app','eyadex_auth','eyadex_platform']) AS r
      ) AS "fnPrivs",
      (SELECT (NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
          AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication
          AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.roleid = r.oid OR m.member = r.oid))
       FROM pg_roles r WHERE r.rolname = 'eyadex_pdf_retention'
      ) AS "retentionRoleOk",
      (SELECT json_agg(json_build_object('table', t, 'ok',
          has_table_privilege('eyadex_pdf_retention', 'public.' || t, 'SELECT')
          AND has_table_privilege('eyadex_pdf_retention', 'public.' || t, 'DELETE')
          AND NOT has_table_privilege('eyadex_pdf_retention', 'public.' || t, 'INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER')) ORDER BY t)
       FROM unnest(ARRAY['invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts']) AS t
      ) AS "retentionTablePrivs",
      (SELECT count(*)::int FROM pg_class
       WHERE relname IN ('invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts')
         AND relrowsecurity AND relforcerowsecurity
      ) AS "forcedRlsCount",
      (SELECT count(*)::int FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename IN ('invoice_pdf_jobs','invoice_pdf_upload_attempts','invoice_pdf_artifacts')
         AND policyname = 'retention' AND roles = '{eyadex_pdf_retention}'
      ) AS "retentionPolicyCount"
  `);
  return facts!;
}

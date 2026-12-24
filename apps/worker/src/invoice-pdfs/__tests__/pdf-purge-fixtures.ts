import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { urls as dispatchUrls } from "../../invitation-mail/__tests__/dispatch-fixtures.ts";
import { owner, ownerJson, q } from "./pdf-job-fixtures.ts";

export {
  owner,
  ownerJson,
  q,
  urls,
  cancelSyntheticActiveJobs,
  seedWorld,
} from "./pdf-job-fixtures.ts";

export const dispatcherUrl = (): string => dispatchUrls().dispatcher;

let purgeVersion = 500_000;
const nextVersion = (): number => {
  purgeVersion += 1;
  return purgeVersion;
};

export interface PurgeClinic {
  readonly clinicId: string;
  readonly invoiceId: string;
}

export function seedPurgeClinic(): PurgeClinic {
  const clinicId = randomUUID();
  const invoiceId = randomUUID();
  const slug = `p4a-${clinicId.slice(0, 8)}`;
  owner(`INSERT INTO clinics (id,slug,name_ar,name_en,specialty,default_language,timezone,
      status,expires_at,max_users,max_branches,created_at,updated_at)
    VALUES (${q(clinicId)},${q(slug)},'synthetic','synthetic','general','en','UTC','active',
      clock_timestamp()+interval '1 day',10,10,clock_timestamp(),clock_timestamp());
    INSERT INTO branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
    VALUES (${q(clinicId)},${q(clinicId)},'synthetic','synthetic',true,clock_timestamp(),clock_timestamp());
    INSERT INTO patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,
      registration_branch_id,status,created_at,updated_at)
    VALUES (${q(clinicId)},${q(clinicId)},'1','synthetic','+96500000000','2000-01-01','male',
      ${q(clinicId)},'active',clock_timestamp(),clock_timestamp());
    INSERT INTO invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,
      issued_at,currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,
      created_by,created_at,updated_at)
    VALUES (${q(clinicId)},${q(invoiceId)},${q(clinicId)},${q(clinicId)},2026,1,'SYN-1','issued','manual',
      clock_timestamp(),'KWD',3,0,0,0,0,0,${q(clinicId)},clock_timestamp(),clock_timestamp())`);
  return { clinicId, invoiceId };
}

export type TerminalStatus = "failed" | "cancelled" | "superseded" | "expired";

export interface ChainSpec {
  readonly jobId?: string;
  readonly uploadId?: string;
  readonly artifactId?: string;
  readonly status?: TerminalStatus;
  readonly jobUpdatedAt: string;
  readonly cleanupDueAt?: string | null;
  readonly withUpload?: boolean;
  readonly uploadState?:
    "allocated" | "unknown" | "uploaded" | "published" | "deleting" | "deleted";
  readonly writerStopped?: boolean;
  readonly uploadDeletedAt?: string | null;
  readonly uploadTerminalAt?: string | null;
  readonly withArtifact?: boolean;
  readonly artifactState?: "ready" | "expired" | "deleting" | "deleted";
  readonly artifactDeletedAt?: string | null;
  readonly attempt?: number;
  readonly fence?: number;
}

export interface SeededChain {
  readonly jobId: string;
  readonly uploadId: string | null;
  readonly artifactId: string | null;
}

/**
 * Batch-inserts terminal jobs and their evidence rows in one owner transaction using
 * `session_replication_role = replica` (the technique of `db/tests/pdf-ledger-clock-races.py`).
 * Only terminal statuses are accepted here so `invoice_pdf_capacity.admitted` is never drifted.
 */
export function seedTerminalChains(
  clinicId: string,
  invoiceId: string,
  specs: readonly ChainSpec[],
): SeededChain[] {
  const results: SeededChain[] = [];
  const statements: string[] = ["SET LOCAL session_replication_role = replica;"];
  for (const spec of specs) {
    const jobId = spec.jobId ?? randomUUID();
    const status = spec.status ?? "cancelled";
    const attempt = spec.attempt ?? 1;
    const fence = spec.fence ?? attempt;
    const errorCode =
      status === "expired"
        ? "NULL"
        : status === "cancelled"
          ? "'cancelled'"
          : status === "superseded"
            ? "'superseded'"
            : "'store_unavailable'";
    const dueSql = spec.cleanupDueAt ? `${spec.cleanupDueAt}` : "NULL";
    statements.push(`INSERT INTO invoice_pdf_jobs (clinic_id,id,invoice_id,invoice_version,
        render_revision,status,attempt,retry_count,fence,clinic_slot,cleanup_due_at,error_code,
        created_at,updated_at)
      VALUES (${q(clinicId)},${q(jobId)},${q(invoiceId)},${nextVersion()},'typst:1:1:1',
        ${q(status)},${attempt},0,${fence},NULL,${dueSql},${errorCode},
        ${spec.jobUpdatedAt},${spec.jobUpdatedAt});`);
    let uploadId: string | null = null;
    let artifactId: string | null = null;
    if (spec.withUpload !== false) {
      uploadId = spec.uploadId ?? randomUUID();
      const uploadState = spec.uploadState ?? "deleted";
      const stopped =
        spec.writerStopped ??
        (uploadState === "uploaded" ||
          uploadState === "published" ||
          uploadState === "deleting" ||
          uploadState === "deleted");
      const key = `clinic/${clinicId}/invoice-pdfs/${jobId}/${uploadId}`;
      const delSql =
        spec.uploadDeletedAt === undefined
          ? uploadState === "deleted"
            ? spec.jobUpdatedAt
            : "NULL"
          : (spec.uploadDeletedAt ?? "NULL");
      const termSql =
        spec.uploadTerminalAt === undefined
          ? uploadState === "allocated"
            ? "NULL"
            : spec.jobUpdatedAt
          : (spec.uploadTerminalAt ?? "NULL");
      const stopSql = stopped ? (termSql === "NULL" ? spec.jobUpdatedAt : termSql) : "NULL";
      statements.push(`INSERT INTO invoice_pdf_upload_attempts (clinic_id,id,job_id,attempt,fence,
          state,storage_key,upload_deadline_at,writer_stopped_at,cleanup_due_at,deleted_at,
          terminal_at,created_at,updated_at)
        VALUES (${q(clinicId)},${q(uploadId)},${q(jobId)},${attempt},${fence},${q(uploadState)},
          ${q(key)},${spec.jobUpdatedAt},${stopSql},NULL,${delSql},${termSql},
          ${spec.jobUpdatedAt},${spec.jobUpdatedAt});`);
      if (spec.withArtifact !== false) {
        artifactId = spec.artifactId ?? randomUUID();
        const artifactState = spec.artifactState ?? "deleted";
        const artDelSql =
          spec.artifactDeletedAt === undefined
            ? artifactState === "deleted"
              ? spec.jobUpdatedAt
              : "NULL"
            : (spec.artifactDeletedAt ?? "NULL");
        statements.push(`INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,
            cipher_key_version,byte_length,published_at,expires_at,deleted_at)
          SELECT ${q(clinicId)},${q(artifactId)},${q(jobId)},${q(uploadId)},${q(artifactState)},
            1,1024,t.pub,t.pub+interval '24 hours',${artDelSql}
          FROM (SELECT (${spec.jobUpdatedAt}) AS pub) AS t;`);
      }
    }
    results.push({ jobId, uploadId, artifactId });
  }
  owner(statements.join("\n"));
  return results;
}

export interface SurvivingIds {
  readonly jobs: string[];
  readonly uploads: string[];
  readonly artifacts: string[];
}

export function survivingIds(clinicId: string): SurvivingIds {
  const [row] = ownerJson<SurvivingIds[]>(`
    SELECT
      COALESCE((SELECT json_agg(id::text ORDER BY id) FROM invoice_pdf_jobs WHERE clinic_id=${q(clinicId)}), '[]'::json) AS jobs,
      COALESCE((SELECT json_agg(id::text ORDER BY id) FROM invoice_pdf_upload_attempts WHERE clinic_id=${q(clinicId)}), '[]'::json) AS uploads,
      COALESCE((SELECT json_agg(id::text ORDER BY id) FROM invoice_pdf_artifacts WHERE clinic_id=${q(clinicId)}), '[]'::json) AS artifacts
  `);
  return row!;
}

export interface RowSnapshot {
  readonly jobs: Record<string, unknown>[];
  readonly uploads: Record<string, unknown>[];
  readonly artifacts: Record<string, unknown>[];
}

/** Captures full row contents (including retention clocks and markers) for unchanged assertions. */
export function snapshotClinicRows(
  clinicId: string,
  ids: {
    readonly jobs?: readonly string[];
    readonly uploads?: readonly string[];
    readonly artifacts?: readonly string[];
  },
): RowSnapshot {
  const list = (values: readonly string[] | undefined) =>
    values && values.length > 0 ? values.map((v) => `${q(v)}::uuid`).join(",") : null;
  const jobsIn = list(ids.jobs);
  const uploadsIn = list(ids.uploads);
  const artifactsIn = list(ids.artifacts);
  const [row] = ownerJson<RowSnapshot[]>(`
    SELECT
      ${jobsIn ? `COALESCE((SELECT json_agg(j ORDER BY j.id) FROM invoice_pdf_jobs j WHERE j.clinic_id=${q(clinicId)} AND j.id IN (${jobsIn})), '[]'::json)` : `'[]'::json`} AS jobs,
      ${uploadsIn ? `COALESCE((SELECT json_agg(u ORDER BY u.id) FROM invoice_pdf_upload_attempts u WHERE u.clinic_id=${q(clinicId)} AND u.id IN (${uploadsIn})), '[]'::json)` : `'[]'::json`} AS uploads,
      ${artifactsIn ? `COALESCE((SELECT json_agg(a ORDER BY a.id) FROM invoice_pdf_artifacts a WHERE a.clinic_id=${q(clinicId)} AND a.id IN (${artifactsIn})), '[]'::json)` : `'[]'::json`} AS artifacts
  `);
  return row!;
}

/** Runs SQL over stdin as `eyadex_dispatcher` with UTC timezone. */
export function dispatcherSql(query: string): string {
  return execFileSync("psql", [dispatcherUrl(), "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: query,
    env: { ...process.env, PGCLIENTENCODING: "UTF8", PGTZ: "UTC" },
    encoding: "utf8",
  }).trim();
}

export interface SimpleQueryHandle {
  readonly appName: string;
  readonly output: Promise<string>;
  kill(): void;
}

/** Launches one `psql -c` simple-query message as `eyadex_dispatcher` in UTC. */
export function startDispatcherSimpleQuery(appName: string, command: string): SimpleQueryHandle {
  const child = spawn(
    "psql",
    [dispatcherUrl(), "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-c", command],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PGAPPNAME: appName, PGCLIENTENCODING: "UTF8", PGTZ: "UTC" },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const output = new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`dispatcher psql exited ${code}: ${stderr.trim()}`));
    });
  });
  return {
    appName,
    output,
    kill: () => {
      if (child.exitCode === null) child.kill();
    },
  };
}

export async function waitForBlockedQuery(
  appName: string,
  timeoutMs = 8_000,
): Promise<{ pid: number; queryStart: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = ownerJson<{ pid: number; query_start: string }[]>(`
      SELECT pid, query_start::text AS query_start
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND application_name = ${q(appName)}
        AND cardinality(pg_blocking_pids(pid)) > 0
        AND state = 'active'`);
    if (rows.length === 1) return { pid: rows[0]!.pid, queryStart: rows[0]!.query_start };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`backend ${appName} did not block in time`);
}

export async function waitForBlockedByPid(
  appName: string,
  blockerPid: number,
  timeoutMs = 8_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = ownerJson<{ pid: number }[]>(`
      SELECT pid
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND application_name = ${q(appName)}
        AND ${blockerPid} = ANY(pg_blocking_pids(pid))
        AND state = 'active'`);
    if (rows.length >= 1) return rows[0]!.pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`backend ${appName} did not block on pid ${blockerPid} in time`);
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

import { owner, q, urls } from "./pdf-job-fixtures.ts";

export interface InteractiveSession {
  readonly ready: Promise<void>;
  readonly done: Promise<void>;
  readonly appName: string;
  send(sqlText: string): void;
  close(): void;
}

/**
 * Starts a real `psql` session controlled over stdin so tests can acquire locks, wait for a
 * competing backend via `pg_stat_activity`, and then commit deterministically without sleeps.
 */
export function startInteractiveOwner(initialSql: string): InteractiveSession {
  const appName = `p4b3a-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const child: ChildProcessWithoutNullStreams = spawn(
    "psql",
    [urls().owner, "-X", "-v", "ON_ERROR_STOP=1", "-qAt"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PGAPPNAME: appName, PGCLIENTENCODING: "UTF8" },
    },
  );
  let stderr = "";
  let stdout = "";
  let readyResolved = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const sentinel = `__READY_${appName}__`;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (!readyResolved && stdout.includes(sentinel)) {
      readyResolved = true;
      resolveReady();
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!readyResolved) {
        readyResolved = true;
        rejectReady(new Error(`psql exited early (${code}): ${stderr}`));
      }
      if (code === 0 || code === null) resolve();
      else reject(new Error(`psql exited ${code}: ${stderr}`));
    });
  });

  child.stdin.write(`${initialSql}\nSELECT '${sentinel}';\n`);

  return {
    ready,
    done,
    appName,
    send: (sqlText: string) => {
      if (!child.stdin.destroyed) child.stdin.write(`${sqlText}\n`);
    },
    close: () => {
      if (!child.stdin.destroyed) child.stdin.end();
      if (child.exitCode === null) child.kill();
    },
  };
}

export async function waitUntilBackendBlockedOnLock(
  appName: string,
  timeoutMs = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = owner(`SELECT count(*) FROM pg_stat_activity
      WHERE pid<>pg_backend_pid()
        AND application_name=${q(appName)}
        AND wait_event_type='Lock'
        AND state='active'`);
    if (Number(count) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export async function waitUntilAppBlockedOnLock(timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = owner(`SELECT count(*) FROM pg_stat_activity
      WHERE pid<>pg_backend_pid()
        AND usename='eyadex_app'
        AND wait_event_type='Lock'
        AND state='active'`);
    if (Number(count) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export function installSupersedeWriteBlock(): void {
  owner(`CREATE OR REPLACE FUNCTION p4b3a_test_supersede_block() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status='running' AND NEW.status='superseded' THEN RETURN NULL; END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS p4b3a_test_supersede_block ON invoice_pdf_jobs;
    CREATE TRIGGER p4b3a_test_supersede_block BEFORE UPDATE ON invoice_pdf_jobs
      FOR EACH ROW EXECUTE FUNCTION p4b3a_test_supersede_block()`);
}

export function clearSupersedeWriteBlock(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3a_test_supersede_block ON invoice_pdf_jobs;
    DROP FUNCTION IF EXISTS p4b3a_test_supersede_block()`);
}

export function installReadyWriteBlock(mode: "miss" | "error" = "miss"): void {
  const action = mode === "miss" ? "RETURN NULL" : "RAISE EXCEPTION 'pdf_test_ready_error'";
  owner(`CREATE OR REPLACE FUNCTION p4b3a_test_ready_block() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status='running' AND NEW.status='ready' THEN ${action}; END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS p4b3a_test_ready_block ON invoice_pdf_jobs;
    CREATE TRIGGER p4b3a_test_ready_block BEFORE UPDATE ON invoice_pdf_jobs
      FOR EACH ROW EXECUTE FUNCTION p4b3a_test_ready_block()`);
}

export function clearReadyWriteBlock(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3a_test_ready_block ON invoice_pdf_jobs;
    DROP FUNCTION IF EXISTS p4b3a_test_ready_block()`);
}

/**
 * Installs a trigger named before `invoice_pdf_job_clock` so PostgreSQL fires the sleep after the
 * UPDATE expression evaluated `next_attempt_at` and before `invoice_pdf_job_clock` stamps `updated_at`.
 */
export function installRetryClockLagTrigger(sleepSeconds = 0.3): void {
  owner(`CREATE OR REPLACE FUNCTION aaa_p4b3a_test_retry_lag() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status='running' AND NEW.status='retry_wait' THEN
        PERFORM pg_sleep(${sleepSeconds});
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS aaa_p4b3a_test_retry_lag ON invoice_pdf_jobs;
    CREATE TRIGGER aaa_p4b3a_test_retry_lag BEFORE UPDATE ON invoice_pdf_jobs
      FOR EACH ROW EXECUTE FUNCTION aaa_p4b3a_test_retry_lag()`);
}

export function clearRetryClockLagTrigger(): void {
  owner(`DROP TRIGGER IF EXISTS aaa_p4b3a_test_retry_lag ON invoice_pdf_jobs;
    DROP FUNCTION IF EXISTS aaa_p4b3a_test_retry_lag()`);
}

/**
 * Installs a trigger on `invoice_pdf_artifacts` insert that pauses long enough for an owner
 * update on `patients` to be observed waiting on a row lock while publication holds source locks.
 * Increments a non-transactional sequence before sleeping so callers know deterministically that
 * publication already holds its source locks before sending the competing rename.
 */
export function installPublishPauseTrigger(seconds = 1.5): void {
  owner(`DROP SEQUENCE IF EXISTS p4b3a_test_publish_pause_seq;
    CREATE SEQUENCE p4b3a_test_publish_pause_seq;
    GRANT USAGE ON SEQUENCE p4b3a_test_publish_pause_seq TO eyadex_app;
    CREATE OR REPLACE FUNCTION p4b3a_test_publish_pause() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('p4b3a_test_publish_pause_seq');
      PERFORM pg_sleep(${seconds});
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS p4b3a_test_publish_pause ON invoice_pdf_artifacts;
    CREATE TRIGGER p4b3a_test_publish_pause BEFORE INSERT ON invoice_pdf_artifacts
      FOR EACH ROW EXECUTE FUNCTION p4b3a_test_publish_pause()`);
}

export async function waitUntilPublishPauseFired(timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const fired = owner(
      "SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM p4b3a_test_publish_pause_seq",
    );
    if (Number(fired) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export function clearPublishPauseTrigger(): void {
  owner(`DROP TRIGGER IF EXISTS p4b3a_test_publish_pause ON invoice_pdf_artifacts;
    DROP FUNCTION IF EXISTS p4b3a_test_publish_pause();
    DROP SEQUENCE IF EXISTS p4b3a_test_publish_pause_seq`);
}

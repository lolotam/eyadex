import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(here, "../../../../..");
const sqlDir = join(repoDir, "db", "sql");
const migrateScript = join(repoDir, "db", "migrate.sh");

export function needEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function urlForDb(baseUrl: string, dbName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${encodeURIComponent(dbName)}`;
  return parsed.toString();
}

function pgEnvFor(dbUrl: string): NodeJS.ProcessEnv {
  const parsed = new URL(dbUrl);
  return {
    ...process.env,
    PGCLIENTENCODING: "UTF8",
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || "5432",
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: decodeURIComponent(parsed.pathname.replace(/^\/+/, "")),
  };
}

export function ownerMaintenance(query: string): void {
  const maintenanceUrl = urlForDb(needEnv("EYADEX_TEST_OWNER_URL"), "postgres");
  execFileSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: query,
    env: pgEnvFor(maintenanceUrl),
    encoding: "utf8",
  });
}

/** Creates a disposable database migrated through `maxPrefix` (e.g. `"0076"`, `"0077"`, `"0078"`). */
export function createMigratedDb(dbName: string, maxPrefix: string): void {
  ownerMaintenance(`CREATE DATABASE "${dbName}";`);
  const dir = mkdtempSync(join(tmpdir(), `eyadex-d-api-sql-${maxPrefix}-`));
  try {
    for (const name of readdirSync(sqlDir).sort()) {
      if (/^\d{4}_.+\.sql$/.test(name) && name.slice(0, 4) <= maxPrefix) {
        symlinkSync(join(sqlDir, name), join(dir, name));
      }
    }
    const dbUrl = urlForDb(needEnv("EYADEX_TEST_OWNER_URL"), dbName);
    execFileSync("sh", [migrateScript], {
      cwd: repoDir,
      env: { ...pgEnvFor(dbUrl), MIGRATE_SQL_DIR: dir },
      encoding: "utf8",
      stdio: "pipe",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Terminates lingering sessions and drops a disposable database. */
export function dropDb(dbName: string): void {
  ownerMaintenance(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity` +
      ` WHERE datname = '${dbName}' AND pid <> pg_backend_pid();` +
      ` DROP DATABASE IF EXISTS "${dbName}";`,
  );
}

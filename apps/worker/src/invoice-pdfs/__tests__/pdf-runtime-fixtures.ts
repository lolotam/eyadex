import { execFileSync } from "node:child_process";
import { constants as fsConstants, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import type { Database, DispatcherOutbox } from "@eyadex/db";
import type { S3PdfBlobs } from "../../shared/blob/s3-pdf-blobs.ts";
import type { S3PdfLogos } from "../../shared/blob/s3-pdf-logos.ts";
import type { PdfRuntimeConfig } from "../pdf-runtime-config.ts";
import type { PdfDatabaseUrls } from "../persistence/pg-pdf-prerequisites.ts";
import type { PdfPathCheckOps, PdfTempSpaceOps } from "../rendering/pdf-runtime-prerequisites.ts";
import type { TypstPdfModelRenderer } from "../rendering/typst-pdf-model-renderer.ts";

export const SYNTHETIC_KEY_V1 = Buffer.alloc(32, 0x11).toString("base64");
export const SYNTHETIC_KEY_V2 = Buffer.alloc(32, 0x22).toString("base64");

export function validPdfEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    INVOICE_PDFS_ENABLED: "true",
    INVOICE_PDF_RENDERER_REVISION: "typst-v1",
    INVOICE_PDF_BLOB_S3_ENDPOINT: "https://blobs.s3.example.test",
    INVOICE_PDF_BLOB_S3_BUCKET: "eyadex-pdf-blobs",
    INVOICE_PDF_BLOB_S3_REGION: "me-central-1",
    INVOICE_PDF_BLOB_S3_ACCESS_KEY: "blob-access-synthetic",
    INVOICE_PDF_BLOB_S3_SECRET_KEY: "blob-secret-synthetic",
    INVOICE_PDF_LOGO_S3_ENDPOINT: "https://logos.s3.example.test",
    INVOICE_PDF_LOGO_S3_BUCKET: "eyadex-pdf-logos",
    INVOICE_PDF_LOGO_S3_REGION: "me-central-1",
    INVOICE_PDF_LOGO_S3_ACCESS_KEY: "logo-access-synthetic",
    INVOICE_PDF_LOGO_S3_SECRET_KEY: "logo-secret-synthetic",
    MEDICAL_KEY_VERSION: "1",
    MEDICAL_MASTER_KEY_V1: SYNTHETIC_KEY_V1,
    ...overrides,
  };
}

export function validPdfConfig(): PdfRuntimeConfig {
  return {
    rendererRevision: "typst-v1",
    blobs: {
      endpoint: "https://blobs.s3.example.test",
      bucket: "eyadex-pdf-blobs",
      region: "me-central-1",
      accessKey: "blob-access-synthetic",
      secretKey: "blob-secret-synthetic",
    },
    logos: {
      endpoint: "https://logos.s3.example.test",
      bucket: "eyadex-pdf-logos",
      region: "me-central-1",
      accessKey: "logo-access-synthetic",
      secretKey: "logo-secret-synthetic",
    },
    cipher: { writeVersion: 1 } as PdfRuntimeConfig["cipher"],
  };
}

export function validPdfDatabaseUrls(): PdfDatabaseUrls {
  return {
    app: "postgres://eyadex_app:synthetic-app@127.0.0.1:5432/eyadex",
    platform: "postgres://eyadex_platform:synthetic-platform@127.0.0.1:5432/eyadex",
    dispatcher: "postgres://eyadex_dispatcher:synthetic-dispatcher@127.0.0.1:5432/eyadex",
  };
}

export function fakeDatabase() {
  const db = {
    withTenant: vi.fn(async () => undefined),
    withNewTenant: vi.fn(async () => undefined),
    withNoTenant: vi.fn(async () => undefined),
    ping: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return db as unknown as Database & {
    withTenant: ReturnType<typeof vi.fn>;
    withNewTenant: ReturnType<typeof vi.fn>;
    withNoTenant: ReturnType<typeof vi.fn>;
    ping: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

export function fakeOutbox() {
  const outbox = {
    claimNext: vi.fn(async () => null),
    purgeExpired: vi.fn(async () => 0),
    purgeInvoicePdfEvidence: vi.fn(async () => undefined),
    ping: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return outbox as unknown as DispatcherOutbox & {
    ping: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

export function fakeBlobs() {
  return {
    verifyBucket: vi.fn(async (_signal?: AbortSignal) => undefined),
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    exists: vi.fn(async () => false),
    close: vi.fn(() => undefined),
  } as unknown as S3PdfBlobs & {
    verifyBucket: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    exists: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

export function fakeLogos() {
  return {
    get: vi.fn(async () => Buffer.alloc(0)),
    close: vi.fn(() => undefined),
  } as unknown as S3PdfLogos & {
    get: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}

export function fakeRenderer() {
  return {
    retired: false,
    render: vi.fn(async () => new Uint8Array()),
  } as unknown as TypstPdfModelRenderer & {
    render: ReturnType<typeof vi.fn>;
  };
}

const VALID_FILES = new Set([
  "/app/assets/invoice-pdf/render.mjs",
  "/app/assets/invoice-pdf/template.mjs",
  "/app/assets/invoice-pdf/bind.mjs",
  "/app/assets/invoice-pdf/page-order.mjs",
  "/app/assets/fonts/Amiri-Regular.ttf",
  "/app/assets/fonts/Amiri-Bold.ttf",
  "/usr/local/bin/typst",
  "/usr/local/bin/qpdf-memory",
]);

const VALID_DIRS = new Set(["/app/assets/fonts", "/pdf-root"]);

export function fakePathOps(overrides: Partial<PdfPathCheckOps> = {}): PdfPathCheckOps {
  return {
    platform: "linux",
    realpath: vi.fn(async (target: string) => target),
    lstat: vi.fn(async (target: string) => ({
      isFile: () => VALID_FILES.has(target),
      isDirectory: () => VALID_DIRS.has(target),
      isSymbolicLink: () => false,
    })),
    access: vi.fn(async (target: string, mode?: number) => {
      if (target === "/pdf-root" && mode === fsConstants.W_OK) {
        const error = new Error("EACCES") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
    }),
    ...overrides,
  };
}

export function fakeTempSpaceOps(overrides: Partial<PdfTempSpaceOps> = {}): PdfTempSpaceOps {
  const handle = {
    write: vi.fn(async () => ({ bytesWritten: 1, buffer: Buffer.from([0]) })),
    stat: vi.fn(async () => ({ mode: 0o100600, isFile: () => true })),
    close: vi.fn(async () => undefined),
  };
  return {
    platform: "linux",
    tmpdir: () => "/tmp",
    pdfRoot: "/pdf-root",
    realpath: vi.fn(async (target: string) => target),
    mkdtemp: vi.fn(async (prefix: string) => `${prefix}abc123`),
    stat: vi.fn(async () => ({ mode: 0o040700, isDirectory: () => true })),
    open: vi.fn(async () => handle),
    unlink: vi.fn(async () => undefined),
    rmdir: vi.fn(async () => undefined),
    ...overrides,
  };
}

const needEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export const testDbUrls = () => ({
  owner: needEnv("EYADEX_TEST_OWNER_URL"),
  app: needEnv("EYADEX_TEST_APP_URL"),
  platform: needEnv("EYADEX_TEST_PLATFORM_URL"),
  dispatcher: needEnv("EYADEX_TEST_DISPATCHER_URL"),
});

export function dbUrlFor(baseUrl: string, dbName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${encodeURIComponent(dbName)}`;
  return parsed.toString();
}

export function ownerOnDb(dbUrl: string, query: string): string {
  return execFileSync("psql", [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-1", "-f", "-"], {
    input: query,
    env: { ...process.env, PGCLIENTENCODING: "UTF8" },
    encoding: "utf8",
  }).trim();
}

export function ownerMaintenance(query: string): string {
  const maintenanceUrl = dbUrlFor(testDbUrls().owner, "postgres");
  return execFileSync("psql", [maintenanceUrl, "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: query,
    env: { ...process.env, PGCLIENTENCODING: "UTF8" },
    encoding: "utf8",
  }).trim();
}

export function runSqlFile(dbUrl: string, filePath: string): void {
  execFileSync("psql", [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-q", "-f", filePath], {
    env: { ...process.env, PGCLIENTENCODING: "UTF8" },
    encoding: "utf8",
    stdio: "pipe",
  });
}

export function runSqlBatch(dbUrl: string, files: readonly string[]): void {
  const sql = files.map((file) => readFileSync(file, "utf8")).join("\n;\n");
  execFileSync("psql", [dbUrl, "-X", "-v", "ON_ERROR_STOP=1", "-q", "-f", "-"], {
    input: sql,
    env: { ...process.env, PGCLIENTENCODING: "UTF8" },
    encoding: "utf8",
    stdio: "pipe",
  });
}

export function createTempDb(dbName: string, template?: string): void {
  const clause = template ? ` TEMPLATE "${template}"` : "";
  ownerMaintenance(`CREATE DATABASE "${dbName}"${clause};`);
}

export function dropTempDb(dbName: string): void {
  // Terminate backends on the throwaway DB only so active pools never block DROP DATABASE.
  ownerMaintenance(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity` +
      ` WHERE datname = '${dbName.replace(/'/g, "''")}' AND pid <> pg_backend_pid();` +
      ` DROP DATABASE IF EXISTS "${dbName}";`,
  );
}

export function createDbRole(roleName: string): void {
  ownerMaintenance(
    `CREATE ROLE "${roleName}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;`,
  );
}

export function dropDbRole(roleName: string): void {
  ownerMaintenance(`DROP ROLE IF EXISTS "${roleName}";`);
}

export function listSqlFilesThrough(maxPrefix: string): string[] {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const sqlDir = resolve(here, "../../../../../db/sql");
  return readdirSync(sqlDir)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name.slice(0, 4) <= maxPrefix)
    .sort()
    .map((name) => resolve(sqlDir, name));
}

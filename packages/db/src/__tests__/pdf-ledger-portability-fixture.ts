import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const repoDir = join(pkgDir, "..", "..");
export const catalogScript = join(pkgDir, "pdf-ledger-catalog.mjs");
export const proofDir = join(repoDir, "db", "tests");
export const proofScript = join(proofDir, "pdf-ledger-proof.py");

export const GUARD_MESSAGE =
  'proof statements connect to the proof database, or to a database whose name contains "pdf"; only CREATE DATABASE may be sent to another database';
export const PY_DB_ERROR =
  'PDF_PROOF_DATABASE must match ^[a-z][a-z0-9_]*$ and contain "pdf": ' +
  "the proofs never run against a shared baseline database";

export const BANNED_ENV = [
  "PDF_PROOF_CONTAINER",
  "PDF_PROOF_DATABASE",
  "PDF_PROOF_OUTPUT",
  "PDF_PROOF_ROLE_PREFLIGHT",
  "PYTHONDONTWRITEBYTECODE",
];

const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

// Build from scratch and match keys case-insensitively so Windows `Path` cannot survive beside
// `PATH`, and lowercase banned names cannot leak through on case-insensitive environments.
export function cleanEnv(
  overrides: Record<string, string | undefined> = {},
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const blocked = new Set([...BANNED_ENV, ...Object.keys(overrides)].map((k) => k.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !blocked.has(key.toUpperCase())) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// Only an empty directory goes on PATH: runCatalog spawns process.execPath and runPython spawns
// an absolute interpreter, so docker stays unreachable even when it shares a bin dir with node.
export function noDockerPath(): string {
  return makeTempDir("eyadex-no-docker-");
}

export function findPython(): string | null {
  for (const candidate of ["python3", "python"]) {
    const check = spawnSync(candidate, ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    });
    const resolved = check.stdout?.trim();
    if (check.status === 0 && resolved) return resolved;
  }
  return null;
}

export function requirePython(pythonBin: string | null): string {
  if (pythonBin === null) {
    throw new Error(
      "python3 or python on PATH is needed to run db/tests/pdf-ledger-proof.py portability tests",
    );
  }
  return pythonBin;
}

export function runCatalog(scriptPath: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [scriptPath], {
    cwd: dirname(scriptPath),
    env,
    encoding: "utf8",
  });
}

export function runPython(
  pythonBin: string | null,
  code: string,
  env: NodeJS.ProcessEnv,
  cwd = proofDir,
) {
  const result = spawnSync(requirePython(pythonBin), ["-c", code], { cwd, env, encoding: "utf8" });
  // On Windows, CPython's sys.stderr text stream translates LF to CRLF while spawnSync decodes the
  // pipe verbatim, so normalize here once instead of at every multi-line stderr assertion.
  return {
    ...result,
    stderr:
      typeof result.stderr === "string" ? result.stderr.replaceAll("\r\n", "\n") : result.stderr,
  };
}

export function loadProofSnippet(body: string): string {
  return [
    "import importlib.util, pathlib, sys",
    "sys.dont_write_bytecode = True",
    `spec = importlib.util.spec_from_file_location('proof', pathlib.Path(${JSON.stringify(proofScript)}))`,
    "p = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(p)",
    body,
  ].join("\n");
}

export function stripComments(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("#"))
    .join("\n");
}

export function writeCatalogStub(dir: string, source: string): void {
  const distDir = join(dir, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "schema-drift-shapes.js"), source, "utf8");
}

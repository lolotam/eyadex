import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoDir = join(pkgDir, "..", "..");
const catalogScript = join(pkgDir, "pdf-ledger-catalog.mjs");
const proofDir = join(repoDir, "db", "tests");
const proofScript = join(proofDir, "pdf-ledger-proof.py");

const GUARD_MESSAGE =
  'proof statements connect to the proof database, or to a database whose name contains "pdf"; only CREATE DATABASE may be sent to another database';
const PY_DB_ERROR =
  'PDF_PROOF_DATABASE must match ^[a-z][a-z0-9_]*$ and contain "pdf": ' +
  "the proofs never run against a shared baseline database";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const BANNED_ENV = [
  "PDF_PROOF_CONTAINER",
  "PDF_PROOF_DATABASE",
  "PDF_PROOF_OUTPUT",
  "PDF_PROOF_ROLE_PREFLIGHT",
  "PYTHONDONTWRITEBYTECODE",
];

function cleanEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of BANNED_ENV) delete env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// Restricting PATH to an empty directory plus Node's directory keeps docker unreachable without
// touching the host filesystem or mocking child_process.
function noDockerPath(): string {
  return [makeTempDir("eyadex-no-docker-"), dirname(process.execPath)].join(delimiter);
}

function findPython(): string | null {
  for (const candidate of ["python3", "python"]) {
    const check = spawnSync(candidate, ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    });
    const resolved = check.stdout?.trim();
    if (check.status === 0 && resolved) return resolved;
  }
  return null;
}

const pythonBin = findPython();

function runCatalog(scriptPath: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [scriptPath], {
    cwd: dirname(scriptPath),
    env,
    encoding: "utf8",
  });
}

function runPython(code: string, env: NodeJS.ProcessEnv, cwd = proofDir) {
  if (pythonBin === null) throw new Error("python interpreter not available");
  return spawnSync(pythonBin, ["-c", code], { cwd, env, encoding: "utf8" });
}

function loadProofSnippet(body: string): string {
  return [
    "import importlib.util, pathlib, sys",
    "sys.dont_write_bytecode = True",
    `spec = importlib.util.spec_from_file_location('proof', pathlib.Path(${JSON.stringify(proofScript)}))`,
    "p = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(p)",
    body,
  ].join("\n");
}

function stripComments(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("#"))
    .join("\n");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pdf-ledger-catalog.mjs portability", () => {
  const validDb = { PDF_PROOF_DATABASE: "eyadex_pdf_proof" };
  const validC = { PDF_PROOF_CONTAINER: "proof-pg" };
  const dbPatErr = "PDF_PROOF_DATABASE must match ^[a-z][a-z0-9_]*$";
  const wsErr = "PDF_PROOF_CONTAINER must be a name without whitespace";
  const reqC = "PDF_PROOF_CONTAINER is required";
  const reqDb = "PDF_PROOF_DATABASE is required";

  it.each<[string, Record<string, string>, string[]]>([
    ["missing container", validDb, [reqC]],
    ["empty container", { PDF_PROOF_CONTAINER: "", ...validDb }, [reqC]],
    ["container with whitespace", { PDF_PROOF_CONTAINER: "bad name", ...validDb }, [wsErr]],
    ["missing database", validC, [reqDb]],
    ["empty database", { ...validC, PDF_PROOF_DATABASE: "" }, [reqDb]],
    ...["EY-PDF", "a b", "host=db pdf", "-d eyadex", "9pdf"].map(
      (bad): [string, Record<string, string>, string[]] => [
        `malformed database ${bad}`,
        { ...validC, PDF_PROOF_DATABASE: bad },
        [dbPatErr],
      ],
    ),
    [
      "two invalid targets together",
      { PDF_PROOF_CONTAINER: "bad name", PDF_PROOF_DATABASE: "EY-PDF" },
      [wsErr, dbPatErr],
    ],
    ["nothing set", {}, [reqC, reqDb]],
  ])("refuses %s before calling docker", (_label, overrides, problems) => {
    const r = runCatalog(catalogScript, cleanEnv(overrides));
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(
      `pdf-ledger-catalog needs explicit targets:\n  ${problems.join("\n  ")}\n`,
    );
    expect(r.stdout).toBe("");
  });

  it("refuses valid targets when dist/schema-drift-shapes.js is missing", () => {
    const dir = makeTempDir("eyadex-catalog-no-dist-");
    const copy = join(dir, "pdf-ledger-catalog.mjs");
    copyFileSync(catalogScript, copy);
    const r = runCatalog(copy, cleanEnv({ ...validC, ...validDb, PATH: noDockerPath() }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("dist/schema-drift-shapes.js is missing");
    expect(r.stderr).toContain("pnpm --filter @eyadex/db build");
    expect(r.stderr).not.toContain("docker");
  });

  it("reaches docker only after target and comparator checks pass", () => {
    const r = runCatalog(catalogScript, cleanEnv({ ...validC, ...validDb, PATH: noDockerPath() }));
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain("needs explicit targets");
    expect(r.stderr).not.toContain("is missing:");
    expect(r.stderr).toMatch(/spawnSync docker|ENOENT/);
  });
});

describe("pdf-ledger static portability pins", () => {
  const pyFiles = readdirSync(proofDir)
    .filter((name) => /^pdf-ledger-.*\.py$/.test(name))
    .sort()
    .map((name) => join(proofDir, name));

  it("removes workstation defaults and old transpiler patterns", () => {
    const catalogText = readFileSync(catalogScript, "utf8");
    expect(catalogText).toContain("./dist/schema-drift-shapes.js");
    for (const banned of ["writeFileSync", "unlinkSync", "mkdirSync", "transpileModule"]) {
      expect(catalogText).not.toContain(banned);
    }

    expect(pyFiles.length).toBeGreaterThanOrEqual(7);
    for (const file of [catalogScript, ...pyFiles]) {
      const text = readFileSync(file, "utf8");
      for (const banned of ["F:/", "Dev/Temp", "eyadex_verified", "5e3991ef", "transpileModule"]) {
        expect(text, `${file} contains ${banned}`).not.toContain(banned);
      }
      expect(stripComments(text), `${file} references schema-drift.db.spec.ts`).not.toContain(
        "schema-drift.db.spec.ts",
      );
    }
  });
});

describe("pdf-ledger-proof.py portability", () => {
  const runIfPython = it.runIf(pythonBin !== null);
  const validTargets = () => ({
    PDF_PROOF_CONTAINER: "proof-pg",
    PDF_PROOF_DATABASE: "eyadex_pdf_proof_2",
    PDF_PROOF_OUTPUT: join(makeTempDir("eyadex-py-out-"), "evidence"),
  });
  const c = "proof-pg";
  const db = "eyadex_pdf_proof";
  const out = "/tmp/eyadex-out";
  const baseEnv = { PDF_PROOF_CONTAINER: c, PDF_PROOF_DATABASE: db, PDF_PROOF_OUTPUT: out };
  const reqC = "PDF_PROOF_CONTAINER is required";
  const reqDb = "PDF_PROOF_DATABASE is required";
  const reqOut = "PDF_PROOF_OUTPUT is required";

  runIfPython.each<[string, Record<string, string>, string[]]>([
    ["nothing set", {}, [reqC, reqDb, reqOut]],
    ["missing container alone", { PDF_PROOF_DATABASE: db, PDF_PROOF_OUTPUT: out }, [reqC]],
    ["missing database alone", { PDF_PROOF_CONTAINER: c, PDF_PROOF_OUTPUT: out }, [reqDb]],
    ["missing output alone", { PDF_PROOF_CONTAINER: c, PDF_PROOF_DATABASE: db }, [reqOut]],
    [
      "container with whitespace",
      { ...baseEnv, PDF_PROOF_CONTAINER: "bad name" },
      ["PDF_PROOF_CONTAINER must be a name without whitespace"],
    ],
    [
      "output with surrounding space",
      { ...baseEnv, PDF_PROOF_OUTPUT: " /tmp/eyadex-out " },
      ["PDF_PROOF_OUTPUT must be a directory path without surrounding whitespace"],
    ],
    ...["eyadex", "EY-PDF", "pdf-x"].map((bad): [string, Record<string, string>, string[]] => [
      `invalid database ${bad}`,
      { ...baseEnv, PDF_PROOF_DATABASE: bad },
      [PY_DB_ERROR],
    ]),
  ])("refuses import with %s", (_label, overrides, problems) => {
    const r = runPython(loadProofSnippet(""), cleanEnv(overrides));
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`pdf-ledger proofs need explicit targets:\n  ${problems.join("\n  ")}\n`);
    expect(r.stderr).not.toContain("docker");
  });

  runIfPython("accepts a valid database name with digits and underscores", () => {
    const result = runPython(loadProofSnippet("print(p.DATABASE)"), cleanEnv(validTargets()));
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("eyadex_pdf_proof_2");
  });

  runIfPython.each(["SELECT 1", "CREATE DATABASE x; SELECT 1", "SELECT 1; CREATE DATABASE x"])(
    "refuses non-CREATE-DATABASE SQL on another database: %s",
    (sql) => {
      const result = runPython(
        loadProofSnippet(`p.run(${JSON.stringify(sql)}, database='eyadex')`),
        cleanEnv({ ...validTargets(), PATH: noDockerPath() }),
      );
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(GUARD_MESSAGE);
    },
  );

  runIfPython("lets CREATE DATABASE on another database reach docker", () => {
    const result = runPython(
      loadProofSnippet("p.run('CREATE DATABASE eyadex_pdf_x', database='eyadex')"),
      cleanEnv({ ...validTargets(), PATH: noDockerPath() }),
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain(GUARD_MESSAGE);
    expect(result.stderr).toMatch(/FileNotFoundError|docker/);
  });

  runIfPython("creates the missing output directory and writes empty evidence JSON", () => {
    const targets = validTargets();
    const result = runPython(loadProofSnippet("p.evidence('x.json')"), cleanEnv(targets));
    expect(result.status).toBe(0);
    const outFile = join(targets.PDF_PROOF_OUTPUT, "x.json");
    expect(existsSync(outFile)).toBe(true);
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual([]);
  });

  runIfPython("writes no __pycache__ when role preflight is refused for missing targets", () => {
    const dir = makeTempDir("eyadex-role-preflight-");
    copyFileSync(proofScript, join(dir, "pdf-ledger-proof.py"));
    copyFileSync(
      join(proofDir, "pdf-ledger-role-preflight.py"),
      join(dir, "pdf-ledger-role-preflight.py"),
    );
    const result = spawnSync(pythonBin as string, [join(dir, "pdf-ledger-role-preflight.py")], {
      cwd: dir,
      env: cleanEnv({ PDF_PROOF_ROLE_PREFLIGHT: "1" }),
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("pdf-ledger proofs need explicit targets:");
    expect(existsSync(join(dir, "__pycache__"))).toBe(false);
  });
});

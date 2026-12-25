import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanEnv,
  cleanupTempDirs,
  findPython,
  GUARD_MESSAGE,
  loadProofSnippet,
  makeTempDir,
  noDockerPath,
  proofDir,
  proofScript,
  PY_DB_ERROR,
  requirePython,
  runPython,
} from "./pdf-ledger-portability-fixture.ts";

const pythonBin = findPython();

afterEach(cleanupTempDirs);

describe("pdf-ledger-proof.py portability", () => {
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

  it.each<[string, Record<string, string>, string[]]>([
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
    const r = runPython(pythonBin, loadProofSnippet(""), cleanEnv(overrides));
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`pdf-ledger proofs need explicit targets:\n  ${problems.join("\n  ")}\n`);
    expect(r.stderr).not.toContain("docker");
  });

  it("refuses PDF_PROOF_DATABASE with a trailing newline", () => {
    const r = runPython(
      pythonBin,
      loadProofSnippet(""),
      cleanEnv({ ...baseEnv, PDF_PROOF_DATABASE: "eyadex_pdf\n" }),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`pdf-ledger proofs need explicit targets:\n  ${PY_DB_ERROR}\n`);
  });

  it("accepts a valid database name with digits and underscores", () => {
    const r = runPython(pythonBin, loadProofSnippet("print(p.DATABASE)"), cleanEnv(validTargets()));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("eyadex_pdf_proof_2");
  });

  it.each(["SELECT 1", "CREATE DATABASE x; SELECT 1", "SELECT 1; CREATE DATABASE x"])(
    "refuses non-CREATE-DATABASE SQL on another database: %s",
    (sql) => {
      const r = runPython(
        pythonBin,
        loadProofSnippet(`p.run(${JSON.stringify(sql)}, database='eyadex')`),
        cleanEnv({ ...validTargets(), PATH: noDockerPath() }),
      );
      expect(r.status).toBe(1);
      expect(r.stderr.trim()).toBe(GUARD_MESSAGE);
    },
  );

  it.each<[string, string, string]>([
    ["SELECT 1 on proof-named database with trailing newline", "SELECT 1", "eyadex_pdf\n"],
    ["CREATE DATABASE on another database with trailing newline", "CREATE DATABASE x", "eyadex\n"],
  ])("refuses %s", (_label, sql, database) => {
    const r = runPython(
      pythonBin,
      loadProofSnippet(`p.run(${JSON.stringify(sql)}, database=${JSON.stringify(database)})`),
      cleanEnv({ ...validTargets(), PATH: noDockerPath() }),
    );
    expect(r.status).toBe(1);
    expect(r.stderr.trim()).toBe(GUARD_MESSAGE);
  });

  it("lets CREATE DATABASE on another database reach docker", () => {
    const r = runPython(
      pythonBin,
      loadProofSnippet("p.run('CREATE DATABASE eyadex_pdf_x', database='eyadex')"),
      cleanEnv({ ...validTargets(), PATH: noDockerPath() }),
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain(GUARD_MESSAGE);
    expect(r.stderr).toMatch(/FileNotFoundError|docker/);
  });

  it("creates the missing output directory and writes empty evidence JSON", () => {
    const targets = validTargets();
    const r = runPython(pythonBin, loadProofSnippet("p.evidence('x.json')"), cleanEnv(targets));
    expect(r.status).toBe(0);
    const outFile = join(targets.PDF_PROOF_OUTPUT, "x.json");
    expect(existsSync(outFile)).toBe(true);
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual([]);
  });

  it("writes no __pycache__ when role preflight is refused for missing targets", () => {
    const dir = makeTempDir("eyadex-role-preflight-");
    copyFileSync(proofScript, join(dir, "pdf-ledger-proof.py"));
    copyFileSync(
      join(proofDir, "pdf-ledger-role-preflight.py"),
      join(dir, "pdf-ledger-role-preflight.py"),
    );
    const r = spawnSync(requirePython(pythonBin), [join(dir, "pdf-ledger-role-preflight.py")], {
      cwd: dir,
      env: cleanEnv({ PDF_PROOF_ROLE_PREFLIGHT: "1" }),
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("pdf-ledger proofs need explicit targets:");
    expect(existsSync(join(dir, "__pycache__"))).toBe(false);
  });
});

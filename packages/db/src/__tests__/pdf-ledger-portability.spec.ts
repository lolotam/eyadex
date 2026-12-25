import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  catalogScript,
  cleanEnv,
  cleanupTempDirs,
  makeTempDir,
  noDockerPath,
  proofDir,
  runCatalog,
  stripComments,
  writeCatalogStub,
} from "./pdf-ledger-portability-fixture.ts";

afterEach(cleanupTempDirs);

describe("pdf-ledger portability helpers", () => {
  it("drops banned and overridden keys case-insensitively when building child env", () => {
    const env = cleanEnv(
      { PATH: "/tmp/empty" },
      { Path: "/usr/bin", pdf_proof_database: "x", KEEP: "1" },
    );
    expect(env).toEqual({ KEEP: "1", PATH: "/tmp/empty" });
  });

  it("restricts PATH to a single existing empty directory", () => {
    const pathValue = noDockerPath();
    const entries = pathValue.split(delimiter);
    expect(entries).toHaveLength(1);
    expect(existsSync(entries[0] as string)).toBe(true);
    expect(readdirSync(entries[0] as string)).toEqual([]);
  });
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
    expect(r.stderr).toContain(`${join("dist", "schema-drift-shapes.js")} is missing`);
    expect(r.stderr).toContain("pnpm --filter @eyadex/db build");
    expect(r.stderr).not.toContain("docker");
  });

  it("reaches docker only after target and comparator checks pass", () => {
    const dir = makeTempDir("eyadex-catalog-stub-");
    const copy = join(dir, "pdf-ledger-catalog.mjs");
    copyFileSync(catalogScript, copy);
    writeCatalogStub(
      dir,
      [
        "export const tables = [];",
        "export const mirrorShape = () => ['unused', {}];",
        "export async function databaseShapes(adapter) {",
        "  console.log('STUB_COMPARATOR_LOADED');",
        "  await adapter`SELECT 1`;",
        "  return new Map();",
        "}",
      ].join("\n"),
    );
    const r = runCatalog(copy, cleanEnv({ ...validC, ...validDb, PATH: noDockerPath() }));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("STUB_COMPARATOR_LOADED");
    expect(r.stderr).not.toContain("needs explicit targets");
    expect(r.stderr).not.toContain("is missing:");
    expect(r.stderr).toMatch(/spawnSync docker|ENOENT/);
  });

  it("reports differences in sections beyond the initial five shape keys", () => {
    const dir = makeTempDir("eyadex-catalog-extra-section-");
    const copy = join(dir, "pdf-ledger-catalog.mjs");
    copyFileSync(catalogScript, copy);
    writeCatalogStub(
      dir,
      [
        "const base = {",
        "  columns: ['id:uuid:not null:default=-:identity=NO:generated=NEVER'],",
        "  primaryKey: ['id'],",
        "  foreignKeys: [],",
        "  indexes: [],",
        "  checks: [],",
        "};",
        "export const tables = [{}];",
        "export const mirrorShape = () => ['sample', { ...base, triggers: [] }];",
        "export async function databaseShapes() {",
        "  return new Map([['sample', { ...base, triggers: ['x'] }]]);",
        "}",
      ].join("\n"),
    );
    const r = runCatalog(copy, cleanEnv({ ...validC, ...validDb, PATH: noDockerPath() }));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("PASS: a deliberate mismatch");
    expect(r.stderr).toContain("table mirrors that differ from the live catalog");
    expect(r.stderr).toContain("triggers");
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

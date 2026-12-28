// Read-only comparison of every Drizzle table mirror with the live PostgreSQL catalog, through
// docker exec. It runs the comparator of schema-drift.db.spec.ts (src/schema-drift-shapes.ts) from
// dist/, so build the package first (`pnpm --filter @eyadex/db build`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const DATABASE_NAME = /^[a-z][a-z0-9_]*$/;
const COMPARATOR = new URL("./dist/schema-drift-shapes.js", import.meta.url);

// No defaults: a guessed container or database could be a shared one. Every problem is reported at
// once, and nothing below reaches docker or the filesystem before this passes.
function requireTargets(env) {
  const container = env.PDF_PROOF_CONTAINER ?? "";
  const database = env.PDF_PROOF_DATABASE ?? "";
  const problems = [];
  if (container === "") problems.push("PDF_PROOF_CONTAINER is required");
  else if (/\s/.test(container))
    problems.push("PDF_PROOF_CONTAINER must be a name without whitespace");
  if (database === "") problems.push("PDF_PROOF_DATABASE is required");
  else if (!DATABASE_NAME.test(database))
    problems.push("PDF_PROOF_DATABASE must match ^[a-z][a-z0-9_]*$");
  if (problems.length > 0) {
    console.error(`pdf-ledger-catalog needs explicit targets:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  return { container, database };
}

/**
 * The one comparison every run goes through: each table named by the mirror or by the live
 * catalog, with the sections that differ, so a failure names the table instead of printing both
 * catalogs.
 *
 * @param {Map<string, object>} mirror
 * @param {Map<string, object>} actual
 * @returns {{ table: string, sections: string[] }[]}
 */
function differences(mirror, actual) {
  const differing = [];
  const names = [...new Set([...mirror.keys(), ...actual.keys()])].sort();
  for (const table of names) {
    const expected = mirror.get(table);
    const live = actual.get(table);
    if (expected === undefined || live === undefined) {
      differing.push({
        table,
        sections: [
          expected === undefined ? "missing from the mirror" : "missing from the live catalog",
        ],
      });
      continue;
    }
    // Every key of either shape takes part, so a section later added to Shape cannot be skipped.
    const sections = [...new Set([...Object.keys(expected), ...Object.keys(live)])].filter(
      (section) => !isDeepStrictEqual(expected[section], live[section]),
    );
    if (sections.length > 0) differing.push({ table, sections });
  }
  return differing;
}

/**
 * Teeth for the comparison itself: one column line of one mirror table, altered in memory only,
 * must come back as a mismatch naming that table. Were the comparison to let it through, a green
 * run below would prove nothing.
 *
 * @param {Map<string, object>} mirror
 * @param {Map<string, object>} actual
 */
function selfCheck(mirror, actual) {
  const [table, shape] = mirror.entries().next().value;
  const altered = structuredClone(shape);
  altered.columns[0] += ":self-check";
  const reported = differences(new Map(mirror).set(table, altered), actual).find(
    (difference) => difference.table === table,
  );
  assert.ok(
    reported?.sections.includes("columns"),
    `the deliberately altered mirror of ${table} was not reported as a mismatch`,
  );
  console.log(`PASS: a deliberate mismatch in the ${table} mirror is reported`);
}

const { container, database } = requireTargets(process.env);
if (!existsSync(COMPARATOR)) {
  console.error(
    `${fileURLToPath(COMPARATOR)} is missing: run \`pnpm --filter @eyadex/db build\` first`,
  );
  process.exit(1);
}
const { databaseShapes, mirrorShape, tables } = await import(COMPARATOR.href);

// psql prints each result as one JSON array: the comparator's tagged queries need no postgres.js.
const adapter = async (strings) => {
  const sql = "SELECT coalesce(json_agg(q),'[]'::json) FROM (" + strings.join("") + ") q";
  return JSON.parse(
    execFileSync(
      "docker",
      ["exec", container, "psql", "-XAt", "-U", "eyadex_owner", "-d", database, "-c", sql],
      { encoding: "utf8" },
    ),
  );
};

const actual = await databaseShapes(adapter);
const mirror = new Map(tables.map(mirrorShape));
selfCheck(mirror, actual);
const differing = differences(mirror, actual);
assert.deepStrictEqual(differing, [], "table mirrors that differ from the live catalog");
console.log(`PASS: ${mirror.size} table mirrors match live local PostgreSQL catalog`);

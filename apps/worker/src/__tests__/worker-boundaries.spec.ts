import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = fileURLToPath(new URL(".", import.meta.url));
const workerSrc = resolve(here, "..");
const repoRoot = resolve(workerSrc, "../../..");
const sharedDir = resolve(workerSrc, "shared");
const dbSrc = resolve(repoRoot, "packages/db/src");

const LEGACY_SHARED_CROSS_DOMAIN_ALLOWLIST = new Set([
  "shared/blob/s3-pdf-blobs.ts",
  "shared/blob/s3-pdf-logos.ts",
  "shared/blob/s3-export-blobs.ts",
  "shared/named-platform-sender.ts",
]);

const CODE_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...walkSourceFiles(full));
      continue;
    }
    if (!entry.isFile()) continue;
    if (/\.(spec|test)\.ts$/.test(entry.name)) continue;
    const ext = entry.name.slice(entry.name.lastIndexOf("."));
    if (CODE_EXTENSIONS.has(ext)) results.push(full);
  }
  return results;
}

function extractSpecifiers(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  const specifiers: string[] = [];
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of stripped.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

function extractInterfaceKeys(source: string, interfaceName: string): string[] {
  const start = source.indexOf(`export interface ${interfaceName}`);
  if (start === -1) throw new Error(`Missing interface ${interfaceName}`);
  const open = source.indexOf("{", start);
  let braceDepth = 0;
  let end = open;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") braceDepth += 1;
    else if (source[i] === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = source
    .slice(open + 1, end)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  const keys: string[] = [];
  let parenDepth = 0;
  for (const line of body.split(/\r?\n/)) {
    if (parenDepth === 0) {
      const match = line.match(/^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??\s*[:(]/);
      if (match?.[1]) keys.push(match[1]);
    }
    for (const ch of line) {
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
    }
  }
  return keys.sort();
}

describe("worker module and package boundaries", () => {
  it("forbids apps/api and @eyadex/api imports across apps/worker/src", () => {
    const violations: string[] = [];
    for (const file of walkSourceFiles(workerSrc)) {
      const source = readFileSync(file, "utf8");
      const relFile = toPosix(relative(workerSrc, file));
      for (const spec of extractSpecifiers(source)) {
        if (spec.startsWith("@eyadex/api") || /(?:^|\/)apps\/api(?:\/|$)/.test(spec)) {
          violations.push(`${relFile} -> ${spec}`);
          continue;
        }
        if (spec.startsWith(".")) {
          const resolved = toPosix(relative(repoRoot, resolve(dirname(file), spec)));
          if (resolved.startsWith("apps/api/")) {
            violations.push(`${relFile} -> ${spec} (${resolved})`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps apps/worker/src/shared free of business-area imports outside the frozen 4-file allowlist", () => {
    const violations: string[] = [];
    for (const file of walkSourceFiles(sharedDir)) {
      const relFile = toPosix(relative(workerSrc, file));
      if (LEGACY_SHARED_CROSS_DOMAIN_ALLOWLIST.has(relFile)) continue;
      const source = readFileSync(file, "utf8");
      for (const spec of extractSpecifiers(source)) {
        if (!spec.startsWith(".")) continue;
        const resolved = toPosix(relative(workerSrc, resolve(dirname(file), spec)));
        if (resolved.startsWith("shared/")) continue;
        violations.push(`${relFile} -> ${spec} (${resolved})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps DatabaseOptions and DispatcherOutbox surfaces unwidened", () => {
    const optionsSource = readFileSync(resolve(dbSrc, "options.ts"), "utf8");
    const dispatcherSource = readFileSync(resolve(dbSrc, "dispatcher.ts"), "utf8");
    expect(extractInterfaceKeys(optionsSource, "DatabaseOptions")).toEqual([
      "connectTimeoutSeconds",
      "ids",
      "maxConnections",
      "role",
      "transactionTimeoutMs",
      "url",
    ]);
    expect(extractInterfaceKeys(dispatcherSource, "DispatcherOutbox")).toEqual([
      "claimNext",
      "close",
      "ping",
      "purgeExpired",
      "purgeInvoicePdfEvidence",
    ]);
  });
});

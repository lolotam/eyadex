import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const mainPath = resolve(here, "../../main.ts");

function indexOrFail(source: string, pattern: RegExp, label: string): number {
  const match = pattern.exec(source);
  if (match === null) {
    // Use an assertion instead of throwing so the baseline reports a clear assertion failure.
    expect(match, `expected main.ts to contain ${label}`).not.toBeNull();
    return -1;
  }
  return match.index;
}

describe("apps/api/src/main.ts boot order (Group 4a)", () => {
  it("composes inside try before createApp, passes facets and onShutdown, installs hooks/watchdog before prove, proves before listen, and cleans up on catch", () => {
    const source = readFileSync(mainPath, "utf8");

    const tryIndex = indexOrFail(source, /\btry\s*\{/, "boot try block");
    const catchIndex = indexOrFail(source, /\}\s*catch\s*\(/, "boot catch block");
    const composeMatches = [...source.matchAll(/\bcomposeInvoicePdfs\s*\(\s*process\.env\s*\)/g)];
    expect(composeMatches, "composeInvoicePdfs(process.env) must be called once").toHaveLength(1);
    const composeIndex = composeMatches[0]?.index ?? -1;

    const createAppIndex = indexOrFail(source, /\bcreateApp\s*\(/, "createApp(");
    const hooksIndex = indexOrFail(source, /\.enableShutdownHooks\s*\(/, "enableShutdownHooks(");
    const watchIndex = indexOrFail(source, /\bwatchShutdown\s*\(/, "watchShutdown(");
    const proveIndex = indexOrFail(
      source,
      /\bawait\s+.*\.prove\s*\(\s*app\s*\)/,
      "await *.prove(app)",
    );
    const listenIndex = indexOrFail(source, /\bawait\s+app\.listen\s*\(/, "await app.listen(");

    expect(composeIndex).toBeGreaterThan(tryIndex);
    expect(composeIndex).toBeLessThan(createAppIndex);
    expect(createAppIndex).toBeLessThan(hooksIndex);
    expect(createAppIndex).toBeLessThan(watchIndex);
    expect(hooksIndex).toBeLessThan(proveIndex);
    expect(watchIndex).toBeLessThan(proveIndex);
    expect(proveIndex).toBeLessThan(listenIndex);
    expect(listenIndex).toBeLessThan(catchIndex);

    const createBlock = source.slice(createAppIndex, hooksIndex);
    expect(createBlock).toMatch(/\binvoicePdfStatus\b/);
    expect(createBlock).toMatch(/\binvoicePdfRequest\b/);
    expect(createBlock).toMatch(/\binvoicePdfDownload\b/);
    expect(createBlock).toMatch(/\bonShutdown\b/);
    expect(createBlock).toMatch(/\.release\b/);

    const catchBlock = source.slice(catchIndex);
    const closeInCatch = indexOrFail(catchBlock, /\.close\s*\(/, "app.close() in catch");
    const releaseInCatch = indexOrFail(catchBlock, /\.release\s*\(/, "release() in catch");
    const logInCatch = indexOrFail(catchBlock, /api failed to start/, "api failed to start log");
    const exitInCatch = indexOrFail(catchBlock, /process\.exit\s*\(\s*1\s*\)/, "process.exit(1)");

    expect(closeInCatch).toBeGreaterThanOrEqual(0);
    expect(releaseInCatch).toBeGreaterThanOrEqual(0);
    expect(logInCatch).toBeGreaterThanOrEqual(0);
    expect(exitInCatch).toBeGreaterThan(logInCatch);
  });
});

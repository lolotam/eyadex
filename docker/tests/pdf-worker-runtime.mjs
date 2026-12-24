import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const image = process.argv[2];
assert.ok(image, "Usage: node docker/tests/pdf-worker-runtime.mjs <image>");

const suffix = randomUUID().slice(0, 8);
const SYNTHETIC_KEY_A = Buffer.alloc(32, 0x31).toString("base64");
const SYNTHETIC_KEY_B = Buffer.alloc(32, 0x32).toString("base64");
const SYNTHETIC_SECRET = "SYNTHETIC_RESEND_SENTINEL_VALUE";
const INVALID_SWITCH_SENTINEL = "INVALID_PDF_SWITCH_SENTINEL";

function baseEnv(extra = {}) {
  return {
    WORKER_HOST: "127.0.0.1",
    WORKER_PORT: "3002",
    LOG_LEVEL: "info",
    DATABASE_URL: "postgres://eyadex_app:syn@127.0.0.1:1/eyadex",
    DISPATCHER_DATABASE_URL: "postgres://eyadex_dispatcher:syn@127.0.0.1:1/eyadex",
    PLATFORM_DATABASE_URL: "postgres://eyadex_platform:syn@127.0.0.1:1/eyadex",
    OUTBOX_SEAL_KEY: SYNTHETIC_KEY_A,
    MAIL_PROVIDER_SEAL_KEY: SYNTHETIC_KEY_B,
    APP_URL: "https://app.example.test",
    PLATFORM_URL: "https://platform.example.test",
    RESEND_API_KEY: SYNTHETIC_SECRET,
    MAIL_FROM: "Eyadex <no-reply@example.test>",
    ...extra,
  };
}

function envArgs(env) {
  return Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
}

function docker(args, opts = {}) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", ...opts });
}

function rmForce(name) {
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
}

async function waitForHealth(name, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  const probe =
    "fetch('http://127.0.0.1:3002/health').then(async r => console.log(r.status + ':' + await r.text()))";
  while (Date.now() < deadline) {
    const out = spawnSync("docker", ["exec", name, "node", "-e", probe], { encoding: "utf8" });
    if (out.status === 0 && out.stdout.startsWith("200:")) return out.stdout.trim();
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for /health on ${name}`);
}

function testDisabledBoot() {
  const name = `eyadex-pdf-off-${suffix}`;
  try {
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      ...envArgs(baseEnv({ INVOICE_PDFS_ENABLED: "false" })),
      image,
    ]);
    return (async () => {
      const health = await waitForHealth(name);
      assert.equal(health, '200:{"status":"ok"}');

      const pid1 = docker(["exec", name, "cat", "/proc/1/comm"]).trim();
      assert.equal(pid1, "tini");
      const user = docker(["exec", name, "id", "-un"]).trim();
      assert.equal(user, "eyadex");

      const readyProbe =
        "fetch('http://127.0.0.1:3002/health/ready').then(async r => console.log(r.status + ':' + await r.text()))";
      const readyRaw = docker(["exec", name, "node", "-e", readyProbe]).trim();
      assert.ok(readyRaw.startsWith("503:"), `Expected 503 readiness, got ${readyRaw}`);
      const readyBody = JSON.parse(readyRaw.slice(4));
      assert.deepEqual(readyBody.pools, {
        app: "down",
        dispatcher: "down",
        platform: "down",
      });

      const stopOut = spawnSync("docker", ["stop", "-t", "60", name], { encoding: "utf8" });
      assert.equal(stopOut.status, 0, stopOut.stderr);
      const exitCode = docker(["inspect", "-f", "{{.State.ExitCode}}", name]).trim();
      assert.equal(exitCode, "0");

      const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
      const combined = `${logs.stdout}${logs.stderr}`;
      assert.ok(combined.includes("worker shutdown started"), "missing shutdown started log");
      assert.ok(combined.includes("worker shutdown completed"), "missing shutdown completed log");
      assert.ok(!combined.includes("worker shutdown timed out"), "unexpected shutdown timeout");
      assert.ok(!combined.includes("invoicePdf"), "unexpected invoicePdf key in logs");
      assert.ok(!combined.toLowerCase().includes("invoice pdf"), "unexpected invoice pdf log");
      assert.ok(!combined.includes(SYNTHETIC_SECRET), "synthetic secret leaked in logs");
      assert.ok(!combined.includes(SYNTHETIC_KEY_A), "seal key A leaked in logs");
      assert.ok(!combined.includes(SYNTHETIC_KEY_B), "seal key B leaked in logs");
    })();
  } finally {
    // Cleanup happens after async completion in run().
  }
}

function testInvalidSwitch() {
  const name = `eyadex-pdf-bad-${suffix}`;
  try {
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      ...envArgs(baseEnv({ INVOICE_PDFS_ENABLED: INVALID_SWITCH_SENTINEL })),
      image,
    ]);
    const deadline = Date.now() + 15_000;
    let running = "true";
    while (Date.now() < deadline && running === "true") {
      running = docker(["inspect", "-f", "{{.State.Running}}", name]).trim();
      if (running === "true") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
    assert.equal(running, "false", "invalid switch container did not exit within 15s");
    const exitCode = docker(["inspect", "-f", "{{.State.ExitCode}}", name]).trim();
    assert.equal(exitCode, "1");
    const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
    const combined = `${logs.stdout}${logs.stderr}`;
    assert.ok(combined.includes("worker failed to start"), "missing startup failure log");
    assert.ok(!combined.includes("worker started"), "unexpected worker started log");
    assert.ok(combined.includes("INVOICE_PDFS_ENABLED"), "missing variable name in log");
    assert.ok(!combined.includes(INVALID_SWITCH_SENTINEL), "sentinel value leaked in logs");
  } finally {
    rmForce(name);
  }
}

function testRetirementSubprocess(mode) {
  const trigger =
    mode === "race"
      ? "shutdown.install(); shutdown.retire(); setTimeout(() => process.kill(process.pid, 'SIGTERM'), 20);"
      : mode === "sigterm-first"
        ? "shutdown.install(); process.kill(process.pid, 'SIGTERM'); setTimeout(() => shutdown.retire(), 20);"
        : "shutdown.retire();";
  const script = [
    "import { createWorkerShutdown } from '/app/dist/shared/worker-shutdown.js';",
    "import { createWorker } from '/app/dist/worker.js';",
    "const logger = { level: 'info', info(){}, warn(){}, error(){}, fatal(){}, debug(){}, trace(){}, child(){ return this; } };",
    "let drained = false;",
    "const shutdown = createWorkerShutdown({",
    "  logger,",
    "  policy: { drainMs: 5000, watchdogMs: 10000, useProcessExit: true, exit: (c) => { console.log('RETIRED_EXIT:' + c + ':DRAINED:' + drained); process.exit(c); } },",
    "  stop: async () => new Promise((r) => setTimeout(r, 100)),",
    "  closeApplication: async () => {},",
    "  release: async () => { drained = true; },",
    "});",
    "await createWorker({ shutdown }, logger);",
    "shutdown.startupSettled();",
    trigger,
  ].join("\n");
  const out = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      image,
      "/usr/local/bin/node",
      "--conditions=eyadex-runtime",
      "--input-type=module",
      "-e",
      script,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(out.status, 1, `expected exit 1 for ${mode}, got ${out.status}: ${out.stderr}`);
  assert.equal(out.stderr, "", `expected empty stderr for ${mode}, got: ${out.stderr}`);
  assert.ok(
    out.stdout.includes("RETIRED_EXIT:1:DRAINED:true"),
    `missing retirement sentinel for ${mode}: ${out.stdout}`,
  );
}

async function run() {
  const offName = `eyadex-pdf-off-${suffix}`;
  try {
    await testDisabledBoot();
  } finally {
    rmForce(offName);
  }
  testInvalidSwitch();
  testRetirementSubprocess("alone");
  testRetirementSubprocess("race");
  testRetirementSubprocess("sigterm-first");
  console.log("pdf-worker-runtime: all checks passed");
}

await run();

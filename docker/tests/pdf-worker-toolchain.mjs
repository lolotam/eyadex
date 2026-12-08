#!/usr/local/bin/node
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { assertEmbeddedPdfFonts } from "./pdf-fonts.mjs";

// The stage stand-in replaces BOTH the typst step and the qpdf-memory steps of the packaged child. Each
// wrapped stage runs the real binary and only then sleeps, so one stage alone fits inside the budget while
// the four stages together do not. A stage that outlives its sleep leaves a marker in /dev/shm — the
// container's own tmpfs, so the image needs no writable storage — and those markers, not the wall clock,
// are what tell a deadline shared by all stages from a per-stage timeout: the first stage must leave its
// marker, the second must not. render.mjs execs config.typst and config.qpdf with their own argv, so the
// stand-in must be an executable file; blocking writes nothing to the read-only image.
const STAGE_SLEEP_MS = { compile: 1200, "to-json": 2200, "from-json": 0 };
const COMPILED_MARKER = "/dev/shm/pdf-worker-stage-compiled";
const SURVIVED_MARKER = "/dev/shm/pdf-worker-stage-survived";
if (process.argv[2] === "--stand-in-probe") {
  process.exit(0);
}
if (Object.hasOwn(STAGE_SLEEP_MS, process.argv[2])) {
  const real =
    process.argv[2] === "compile" ? "/usr/local/bin/typst" : "/usr/local/bin/qpdf-memory";
  const chunks = [];
  for (;;) {
    const chunk = Buffer.allocUnsafe(65536);
    const count = readSync(0, chunk, 0, chunk.length, null);
    if (!count) break;
    chunks.push(chunk.subarray(0, count));
  }
  const step = spawnSync(real, process.argv.slice(2), {
    input: Buffer.concat(chunks),
    env: {},
    cwd: "/",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "ignore"],
  });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STAGE_SLEEP_MS[process.argv[2]]);
  // Two markers, because one is not enough: the first proves the stage that must finish did finish, so a
  // machine too slow to reach the second stage fails loudly instead of passing silently.
  appendFileSync(process.argv[2] === "compile" ? COMPILED_MARKER : SURVIVED_MARKER, "1");
  process.stdout.write(step.stdout ?? Buffer.alloc(0));
  // process.exit would cut a piped write short, so the queue is drained first.
  await new Promise((resolve) => process.stdout.write("", resolve));
  process.exit(step.error || step.status === null ? 1 : step.status);
}

// Synthetic-only smoke test of the worker image. P4b-2 wires no renderer into the worker's composition
// root, so the render below calls the packaged child directly.
assert.notEqual(process.getuid(), 0);
assert.equal(existsSync("/app/src"), false, "source files must not enter the runtime bundle");
assert.equal(existsSync("/app/assets/invoice-pdf/build-native.sh"), false);
assert.equal(existsSync("/app/assets/invoice-pdf/qpdf-memory.cc"), false);
assert.match(readFileSync("/proc/self/limits", "utf8"), /^Max core file size\s+0\s+0\s+bytes/m);
for (const name of ["qpdf/LICENSE.txt", "qpdf/NOTICE.md", "typst/LICENSE", "typst/NOTICE"]) {
  assert(readFileSync(`/usr/share/licenses/${name}`).length > 0, "missing tool license/notice");
}
for (const [name, expected] of [
  ["Amiri-Regular.ttf", "ab391c4147d054c48976e98322ad0eefe1427aa0e0502a12a4c75d80a70cfcd7"],
  ["Amiri-Bold.ttf", "cfccb794268e7d573d857e6d6a67f89cf8a053e8ffd85dfa0c8ec1bb36fc4827"],
]) {
  assert.equal(
    createHash("sha256")
      .update(readFileSync(`/app/assets/fonts/${name}`))
      .digest("hex"),
    expected,
  );
}

function child(binary, args, input) {
  const result = spawnSync(binary, args, {
    input,
    env: {},
    cwd: "/",
    timeout: 5000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.status, 0, "packaged PDF tool failed");
  assert.equal(result.error, undefined);
  return result.stdout;
}
assert.match(child("/usr/local/bin/typst", ["--version"]).toString(), /^typst 0\.15\.1\b/);
assert.match(child("/usr/local/bin/qpdf", ["--version"]).toString(), /qpdf version 12\.3\.2\b/);

// A bare specifier inside the mounted /check directory resolves from /check and never reaches
// /app/node_modules, so the deployed workspace package is imported by its absolute path.
const { invoicePdfModel } = await import("/app/node_modules/@eyadex/invoice-pdf/dist/index.js");
const { orderedPages } = await import("/app/assets/invoice-pdf/page-order.mjs");

const model = invoicePdfModel(
  {
    id: "SYN-INVOICE",
    number: "SYN-000001",
    status: "issued",
    source: "manual",
    sourceId: null,
    branchId: "SYN-BRANCH",
    branchNameAr: "فرع تجريبي",
    branchNameEn: "Synthetic Branch",
    patientId: "SYN-PATIENT",
    issuedAt: "2026-01-01T00:00:00.000Z",
    currency: "KWD",
    currencyExponent: 3,
    subtotalMinor: "1000",
    discountMinor: "0",
    taxRateBp: 0,
    taxMinor: "0",
    totalMinor: "1000",
    invoiceDiscount: null,
    voidReason: null,
    voidedAt: null,
    version: 1,
    lines: [
      {
        position: 0,
        kind: "free",
        serviceId: null,
        providerId: null,
        descriptionAr: "فحص تجريبي",
        descriptionEn: "Synthetic examination",
        quantity: 1,
        unitPriceMinor: "1000",
        discount: null,
        lineTotalMinor: "1000",
      },
    ],
  },
  {
    clinicAr: "عيادة تجريبية",
    clinicEn: "Synthetic Clinic",
    timezone: "Asia/Kuwait",
    address: null,
    phone: null,
    commercialRegNo: null,
  },
  "مراجع تجريبي",
);
const paths = {
  typst: "/usr/local/bin/typst",
  qpdf: "/usr/local/bin/qpdf-memory",
  fonts: "/app/assets/fonts",
  root: "/pdf-root",
};
const pdf = child(
  process.execPath,
  ["/app/assets/invoice-pdf/render.mjs", JSON.stringify(paths)],
  Buffer.from(JSON.stringify(model)),
);
assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
assert(pdf.length <= 5 * 1024 * 1024);
const document = JSON.parse(child(paths.qpdf, ["to-json"], pdf));
assert.equal(orderedPages(document).length, 1);
assertEmbeddedPdfFonts(document);

// The packaged child's own refusals: the oversize sentinel and the invalid-contract refusal must survive
// its catch, and neither may write anything. All three stop before qpdf-memory runs, so the bridge binary
// itself is driven past its cap below.
function refused(config, expected) {
  const result = spawnSync(
    process.execPath,
    ["/app/assets/invoice-pdf/render.mjs", JSON.stringify(config)],
    {
      input: Buffer.from(JSON.stringify(model)),
      env: {},
      cwd: "/",
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  assert.equal(result.status, expected, "child refused with the wrong exit code");
  assert.equal(result.stdout.length, 0, "a refused child must not write document bytes");
  assert.equal(result.stderr.length, 0, "a refused child must not write diagnostics");
}
// A real Typst PDF is far above 1024 bytes, so the byte-length bound names it.
refused({ ...paths, outputBytes: 1024 }, 21);
// A step that exits 21 is the memory bridge's own oversize refusal.
refused({ ...paths, typst: "/check/pdf-oversize-bridge.sh" }, 21);
refused({ ...paths, executionMs: 0 }, 4);

// The image's own bridge binary, driven past its 5 MiB cap: an incompressible stream attached to the
// catalog makes the written document too large, and the bridge must answer with its sentinel and no bytes.
// qpdf's inline stream data is base64, and the writer cannot compress random bytes away.
const bloated = JSON.parse(JSON.stringify(document));
const nextId = bloated.qpdf[0].maxobjectid + 1;
bloated.qpdf[0].maxobjectid = nextId;
bloated.qpdf[1][`obj:${nextId} 0 R`] = {
  stream: { dict: {}, data: randomBytes(5 * 1024 * 1024 + 65536).toString("base64") },
};
const catalog = Object.values(bloated.qpdf[1]).find(
  (object) => object.value?.["/Type"] === "/Catalog",
);
catalog.value["/Bloated"] = `${nextId} 0 R`;
const oversize = spawnSync(paths.qpdf, ["from-json"], {
  input: Buffer.from(JSON.stringify(bloated)),
  env: {},
  cwd: "/",
  timeout: 15000,
  maxBuffer: 32 * 1024 * 1024,
  stdio: ["pipe", "pipe", "pipe"],
});
assert.equal(oversize.status, 21, "the bridge must refuse an oversize document with its sentinel");
assert.equal(oversize.stdout.length, 0, "a refused bridge must not write document bytes");
assert.equal(oversize.stderr.length, 0, "a refused bridge must not write diagnostics");

// P4b-2 wires no renderer into the composition root, so this proves the deployed bundle can build the
// adapter P4b-3 will use: the compiled module resolves, the runtime export map works under
// --conditions=eyadex-runtime, and the absolute asset paths with the 30 s worker bound are accepted.
const { TypstPdfModelRenderer } =
  await import("/app/dist/invoice-pdfs/rendering/typst-pdf-model-renderer.js");
const adapterPaths = { ...paths, script: "/app/assets/invoice-pdf/render.mjs" };
new TypstPdfModelRenderer(adapterPaths, 30_000);
// The refusals keep the check honest: a relative path and a bound above the ceiling must not be accepted.
for (const refuse of [
  () => new TypstPdfModelRenderer({ ...adapterPaths, fonts: "assets/fonts" }, 30_000),
  () => new TypstPdfModelRenderer(adapterPaths, 60_001),
]) {
  assert.throws(refuse, (error) => error?.code === "pdf_render_failed");
}

// The child's deadline is total, not per stage. With both steps wrapped, the second stage's own sleep is
// 2200 ms and the first stage's is 1200 ms, so the two already need 3400 ms: inside a 3000 ms bound that
// stage can never finish, on any machine. The markers are what prove it — a stage that outlives its sleep
// writes one, so the first stage must leave its marker and the second must not, while a per-stage timeout
// (which hands that stage the whole 3000 ms) or a hardcoded 5 s bound leaves both behind. The second run
// proves the opposite direction: a bound above the 5 s default is honoured, because the same render
// outlives that default, succeeds, and leaves the marker the first run must not leave.
const wrapper = "/check/pdf-worker-toolchain.mjs";
assert(existsSync("/dev/shm"), "/dev/shm is required by the stage stand-in");
const probe = spawnSync(wrapper, ["--stand-in-probe"], { env: {}, cwd: "/", timeout: 5000 });
assert.equal(probe.error, undefined, "the stage stand-in is not executable in the image");
assert.equal(probe.status, 0, "the stage stand-in must exit 0 when nothing cuts it short");

const modelInput = Buffer.from(JSON.stringify(model));
const wrapped = { ...paths, typst: wrapper, qpdf: wrapper };
const render = (executionMs) =>
  spawnSync(
    process.execPath,
    ["/app/assets/invoice-pdf/render.mjs", JSON.stringify({ ...wrapped, executionMs })],
    {
      input: modelInput,
      env: {},
      cwd: "/",
      timeout: 30000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

rmSync(COMPILED_MARKER, { force: true });
rmSync(SURVIVED_MARKER, { force: true });
const started = Date.now();
const overrun = render(3000);
const elapsed = Date.now() - started;
assert.equal(overrun.error, undefined);
assert.equal(overrun.status, 1, "a render past the total deadline must fail");
assert.equal(overrun.stdout.length, 0, "a failed render must not write document bytes");
assert.equal(overrun.stderr.length, 0, "a failed render must not write diagnostics");
assert.equal(
  existsSync(COMPILED_MARKER),
  true,
  "the first stage never finished, so the second stage was never measured",
);
assert.equal(
  existsSync(SURVIVED_MARKER),
  false,
  "a stage outlived the total deadline, so the bound is not shared across the stages",
);
assert(elapsed >= 1200, "the first stage never ran, so nothing was measured");
assert(elapsed < 4000, "the render outlived the total deadline");

const startedWithin = Date.now();
const within = render(15000);
const elapsedWithin = Date.now() - startedWithin;
assert.equal(within.error, undefined);
assert.equal(within.status, 0, "a render inside a bound above the 5 s default must succeed");
assert.equal(within.stdout.subarray(0, 5).toString("ascii"), "%PDF-");
assert(
  elapsedWithin >= 5000,
  "the render ended inside the 5 s default, so the bound above it was ignored",
);
// The marker has to be reachable at all, otherwise its absence above proves nothing.
assert.equal(
  existsSync(SURVIVED_MARKER),
  true,
  "no stage ever finished, so the marker check above proves nothing",
);
console.log(
  "Worker image: packaged tools, font hashes, zero core limits, non-root render, embedded fonts, child refusals, the bridge sentinel, the deployed adapter and a total deadline passed.",
);

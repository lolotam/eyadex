import { readSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { invoiceSource } from "./template.mjs";
import { bind } from "./bind.mjs";
import { orderedPages } from "./page-order.mjs";

// The API launches this entire pipeline in a killable process group. Only stdin
// and stdout carry document data; argv contains trusted binary/font paths only.
// The PDF steps read above the contract so that an oversize document can be
// named here instead of dying inside the native child as a generic failure.
const PDF_HARD_CAP = 8 * 1024 * 1024;
let overflowed = false;
try {
  const config = JSON.parse(process.argv[2]);
  const executionMs = config.executionMs === undefined ? 5000 : config.executionMs;
  const outputBytes = config.outputBytes === undefined ? 5 * 1024 * 1024 : config.outputBytes;
  if (!Number.isInteger(executionMs) || executionMs < 1 || executionMs > 60000) process.exit(4);
  if (!Number.isInteger(outputBytes) || outputBytes < 1 || outputBytes > 5 * 1024 * 1024)
    process.exit(4);
  const deadline = Date.now() + executionMs;
  const chunks = [];
  let length = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(8192);
    const count = readSync(0, chunk, 0, chunk.length, null);
    if (!count) break;
    length += count;
    if (length > 32 * 1024 * 1024) throw new Error();
    chunks.push(chunk.subarray(0, count));
  }
  const model = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
  const run = (binary, args, input, maxBuffer, outputLimit) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error();
    const result = spawnSync(binary, args, {
      input,
      cwd: "/",
      env: {},
      timeout: remaining,
      killSignal: "SIGKILL",
      maxBuffer,
      stdio: ["pipe", "pipe", "ignore"],
    });
    // The sentinel must beat the generic failure test below, which would hide it.
    // Exit 21 is the native bridge's own oversize refusal, which writes no bytes.
    // Node reserves 1-14 for its own internal failures, so a runtime crash of this
    // script can never be read as an oversize document.
    if (
      outputLimit !== undefined &&
      (result.error?.code === "ENOBUFS" ||
        result.status === 21 ||
        (result.stdout?.length ?? 0) > outputLimit)
    ) {
      overflowed = true;
      process.exitCode = 21;
      throw new Error();
    }
    if (result.error || result.status !== 0) throw new Error();
    return result.stdout;
  };
  const adapted = {
    ...model,
    logoFile: config.logoFile,
    voidDate: model.voidDateEn,
    lines: model.lines.map((line) => ({
      ...line,
      discountReasonAr: line.discountReason,
      discountReasonEn: line.discountReason,
    })),
  };
  const { source, words } = invoiceSource(adapted);
  if (Buffer.byteLength(source) > 32 * 1024 * 1024) throw new Error();
  const intermediate = run(
    config.typst,
    [
      "compile",
      "--format",
      "pdf",
      "--ignore-system-fonts",
      "--font-path",
      config.fonts,
      "--root",
      config.root,
      "-",
      "-",
    ],
    source,
    PDF_HARD_CAP,
    outputBytes,
  );
  const document = JSON.parse(run(config.qpdf, ["to-json"], intermediate, 32 * 1024 * 1024));
  const pageCount = orderedPages(document).length;
  bind(document, words);
  if (orderedPages(document).length !== pageCount) throw new Error();
  const corrected = JSON.stringify(document);
  if (Buffer.byteLength(corrected) > 32 * 1024 * 1024) throw new Error();
  const final = run(config.qpdf, ["from-json"], corrected, PDF_HARD_CAP, outputBytes);
  if (final.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error();
  const checked = JSON.parse(run(config.qpdf, ["to-json"], final, 32 * 1024 * 1024));
  if (orderedPages(checked).length !== pageCount) throw new Error();
  process.stdout.write(final);
} catch {
  // Assertions and native exceptions can contain patient text. Never emit them.
  if (!overflowed) process.exitCode = 1;
}

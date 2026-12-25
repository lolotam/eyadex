// Runs inside a built image (apps/api or apps/worker) with /app as the working directory; the CI jobs
// api-image and worker-image pass this file to `node --input-type=module --eval`. The PDF ledger catalogue
// is a packages/db subpath (ADR-0044 §4): each deployed bundle must resolve it from its own node_modules,
// and it must export exactly the two names the worker facade and the API boot proof import.
const expected = ["PdfBaselineError", "verifyPdfBaseline"];

const fail = (message) => {
  console.error(`pdf_catalog_subpath: ${message}`);
  process.exit(1);
};

// Only a module resolution code or message is printed: neither carries a setting or a value.
const reason = (error) => error?.code ?? String(error?.message);

const catalogue = await import("@eyadex/db/pdf-prerequisites-catalog").catch((error) =>
  fail(`cannot load @eyadex/db/pdf-prerequisites-catalog (${reason(error)})`),
);
const names = Object.keys(catalogue).sort();
if (names.join(",") !== expected.join(",")) {
  fail(`the subpath exports ${names.join(",") || "nothing"}`);
}
if (typeof catalogue.verifyPdfBaseline !== "function") fail("verifyPdfBaseline is not a function");
const neutral = new catalogue.PdfBaselineError();
if (neutral.message !== "pdf_baseline_invalid" || neutral.cause !== undefined) {
  fail("PdfBaselineError is not the neutral fixed error");
}
const root = await import("@eyadex/db").catch((error) =>
  fail(`cannot load @eyadex/db (${reason(error)})`),
);
for (const name of expected) {
  if (name in root) fail(`${name} is re-exported from the package root`);
}
console.log("pdf_catalog_subpath: ok");

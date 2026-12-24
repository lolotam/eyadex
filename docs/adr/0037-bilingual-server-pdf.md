# ADR-0037: Bilingual server PDFs with memory-only Arabic extraction correction

Status: accepted design, recorded 2026-11-04 following the owner's 2026-11-03 confirmation of Amiri,
qpdf and pinned CI extractors. Production implementation and acceptance remain open. This record does
not grant operational authority.

## Context

The approved invoice endpoint returns a bilingual server-rendered PDF; a browser print view was
declined. The receipt uses the same rendering mechanism under its own payment permission. Typst
renders Arabic correctly, but the recorded probes found extraction failures with both the original
IBM Plex font and uncorrected Amiri output. The selected solution adds an ActualText correction and
prints Arabic currency names in full. The source probe 5 files are no longer available, so its
reported results cannot replace reproducible extraction and rendering tests of the implementation.

Patient text must not enter argv, logs, caches or temporary files. The qpdf command-line interface
expects seekable input; writing a patient PDF to disk to satisfy it would violate that constraint.

## Decision

- Render with pinned Typst 0.15.1 and Amiri 1.002 Regular 400/Bold 700. Vendor fonts, licence and hashes
  as specified in `docs/specs/finance-f1-pdf-design.md` §3.2. No runtime network fetching.
- Add qpdf 12.3.2 and apply the selected Arabic-only `/ActualText` correction before returning a PDF.
  A separate, killable helper process uses libqpdf memory APIs; document bytes cross its boundary on
  stdin/stdout and remain in memory inside the helper. A blocking native call on the API event loop
  is not permitted. The parent enforces the total deadline, terminates/reaps every child on failure,
  and releases render capacity only after cleanup. No document input files or decoded JSON files
  are permitted. The existing memory-bridge experiment proves only a roundtrip, not extraction
  correctness or timeout/cleanup behavior.
- Keep model fields allowlisted and amounts formatted from stored values. Patient display name is
  the only patient field in the document. The layout performs no money arithmetic. The Arabic KWD
  label is «دينار كويتي»; other currencies use their full Arabic names.
- Bound the entire Typst/qpdf pipeline: two concurrent renders, queue wait at most two seconds,
  total execution timeout five seconds, intermediate/final PDFs at most 5 MB each and any decoded
  JSON at most 32 MB. Failure kills children, releases capacity and returns no partial/uncorrected
  output. Logs carry fixed failure identifiers/exit codes, never child stderr or document text.
- Disable core dumping for patient-bearing parent/child processes (`RLIMIT_CORE=0`, helper
  non-dumpability before input, and effective container/host capture protection). A piped host crash
  collector must not persist their memory even when the core size limit is zero. Enablement depends
  on verified deployment protection and independent synthetic forced-crash/no-artifact tests for
  qpdf, Typst and each selected Node parent role. Those tests use disposable processes under the
  deployment-equivalent policy; live services receive read-only policy checks, never deliberate
  crashes. A helper-only result or mismatched host collector policy is insufficient for enablement.
- Pin pdf.js 6.3.289 and poppler 25.12.0 in CI for reproducible extraction assertions. Visual page
  equivalence and every required Arabic/English word are adapter-test gates. These extraction tools
  do not run for each request and are not API runtime dependencies.
- Recheck the rendered invoice version/status under `FOR SHARE` in the post-render audit transaction
  for authenticated and public access. On the public path, lock the specific `invoice_links` row
  `FOR SHARE` after the invoice, preserving the existing invoice-before-link order. In that same
  transaction, validate the original link id, token hash, clinic/invoice binding, absence of revocation
  and expiry against a fresh injected-clock read. Keep both locks through the audit insert. An
  absent/revoked/expired/mismatched public link or void invoice takes precedence and returns
  `invoice_link_expired`; only an otherwise valid link with a changed invoice version returns
  `version_conflict` (412). Neither refusal writes an open audit row or returns document bytes.
  Authenticated version changes also return `version_conflict`; a matching void version may render
  its banner. Rendering and network transmission hold no database lock; the final check/audit
  transaction is the decision point. A pre-transaction link lookup is routing only, not the final
  authorization check.
- Measure the complete pipeline on staging with a 50-line invoice. Only p95 ≤150 ms permits the
  synchronous API path. Otherwise use the versioned worker path of the PDF design §4, in a separate
  reviewed slice with its own storage/access tests. Developer timing does not choose placement.

## Model and runtime ownership (P2b)

The root `@eyadex/invoice-pdf` entrypoint owns the pure invoice model builder, header/model
types and deterministic formatting. It depends only on contracts and never loads process or
filesystem modules. The explicit `@eyadex/invoice-pdf/runtime` subpath owns the existing bounded
subprocess mechanics, process-group cleanup and dump-policy refusal. Neither imports API code.
Tenant reads, authorization, input composition, logo validation and temporary-logo ownership,
the `render.mjs` script resolution and native/template assets remain in the API. Old API
model/process paths are compatibility re-exports, preserving `PdfProcessError` and
`PdfCleanupError` identity.
This extraction changes no limits, admission, cleanup, failure semantics, fields or arithmetic.

The API dependency closure includes this internal package under `eyadex-runtime`; existing
Docker workspace build/deploy discovery includes it without new COPY rules. No worker wiring
or PDF activation is introduced. Native validation, staging, performance and activation HOLD
remain independent release gates; pure package validation need not wait for native benchmarks.

## Typst orchestration ownership (P2d)

`@eyadex/invoice-pdf/runtime` also owns Typst model rendering orchestration with trusted
deployment paths and a lazy, single-owner prepared-logo handle. The API adapter resolves its own
`render.mjs` and retains logo retrieval, validation and temporary-file creation. Native/template
assets stay API-owned. Root exports remain pure; API/worker activation and performance, crash,
logo and staging HOLD gates remain unchanged.

## Consequences

The runtime image gains a pinned native dependency and a reviewed memory adapter. Its build,
licences, failure paths, output bounds and no-disk-data behavior need explicit checks. Any change
to fonts or extractor versions requires rerunning the bilingual extraction and rendering evidence.

The existing `UnavailableInvoicePdf` remains until the selected correction is reproduced and the
production implementation passes its gates. This ADR does not claim successful extraction,
production PDF availability or staging performance. Receipt sending and a public receipt link are
outside this decision; receipt PDF access retains `view:payments:*` and its branch/clinic isolation.

## P4b-2: the worker image and the worker reads (ADR-0039)

The worker image now packages this toolchain from the same repository files, with the recipe in
`build-native.sh` and the launcher entrypoint mandatory because `assertPdfDumpPolicy` fails closed without
it. The worker owns its own render-input reads under RLS and reuses neither the API reader nor
`InvoicePdfDocument` (no cross-app import); `invoicePdfModel` stays the single source of the model shape.
The API's own five-second default, its asset ownership and its synchronous path are unchanged. ADR-0039
records the worker bound (30 s inside the 60 s job deadline), the failure mapping and the CI checks.
Release remains HOLD.

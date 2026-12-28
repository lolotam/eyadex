# ADR-0043: Invoice PDF runtime supervision, prerequisites and scheduling

Status: accepted for disabled local implementation and independent review only. Nothing is activated,
migrated or provisioned; `INVOICE_PDFS_ENABLED` stays `false`, and worker registration lands only in
the third pull request of P4b-3d.
Date: 2026-12-24
Related: ADR-0015 (worker image and shutdown watchdog), ADR-0028 (field cipher), ADR-0038 (job
ledger and purge function), ADR-0039 (renderer and toolchain), ADR-0040 (artifact sealing), ADR-0041
(job execution), ADR-0042 (expiry, cleanup and scoped purge), migrations 0077-0078.

## Context

With P4b-3a, P4b-3b and P4b-3c merged, the worker has all invoice PDF execution, cleanup, scanning,
probe and scoped purge building blocks, but none of them is constructed, verified or scheduled. The
remaining slice, P4b-3d, spans configuration, a dedicated tenant pool, baseline and native
prerequisites, clinic discovery, fair multi-cursor scheduling, bounded sanitized diagnostics and
synchronous shutdown/retirement supervision.

Implementing P4b-3d in one pull request would reach roughly 7,700-8,700 changed lines, exceeding the
5,000-line ceiling of `CLAUDE.md` §2. It was initially split into three ordered pull requests before
any test or code was written; during the P4b-3d.2 re-check (estimated ~3,850 lines before review
rounds), PR 2 was split upfront into `2a` and `2b` to keep each pull request comfortably near the
~3,000-line target:

1. **P4b-3d.1 (PR 1, merged as `e7a8bd57` via #221):** configuration, dedicated pool wiring,
   `pg_catalog` and native prerequisites, `PgPdfClinicFinder`, `.env.example` disabled placeholders
   and this ADR. Zero worker registration.
2. **P4b-3d.2a (PR 2a, merged as `4d14c896` via #222):** schedule policy (`pdf-schedule-policy.ts`),
   `PdfClinicCursor` (`pdf-clinic-cursor.ts`), `PdfLoop` (`pdf-loop.ts`), `createPdfJobPoller`
   (`poll-pdf-jobs.ts`, including retirement and `spoolLeftBehind` containment), and bounded
   sanitized diagnostics (`pdf-log.ts` and `INVOICE_PDF_LOG_EVENTS` in `shared/log-events.ts`). Zero
   worker registration.
3. **P4b-3d.2b (PR 2b, merged as `60988d73` via #224):** `sweepPage`/`scanPage`, pre-`settleJob` abort guard,
   `pdf-evidence-lane.ts`, `schedule-pdf-evidence.ts`, `probe-pdf-evidence.ts`,
   `purge-pdf-evidence.ts` and `A2.12` volume/delay measurements. Still zero worker registration.
4. **P4b-3d.3 (PR 3):** lifecycle composition (`invoice-pdfs.ts`), synchronous shutdown supervision
   (`shared/worker-shutdown.ts`), startup extraction (`shared/start-worker.ts`), `main.ts` and
   `worker.ts` registration (both kept at 300 lines or fewer), `releaseOwned` error visibility,
   `poll-pdf-jobs.ts` post-cursor abort guard, off-baseline `0076` boot proof, `0078` disabled
   restart proof, and container runtime verification (`docker/tests/pdf-worker-runtime.mjs`).

## Decisions

### 1. Disabled by default with a strict boolean switch

`INVOICE_PDFS_ENABLED` is read before any other PDF setting. Only `undefined`, `""` and `"false"`
disable the runtime (`null`); only literal `"true"` enables it. Every other value — including
whitespace, `"TRUE"`, `"0"`, `"1"` or non-strings — throws `ConfigurationError("worker",
["INVOICE_PDFS_ENABLED"])`. A disabled runtime is absent: no pool, S3 client, renderer, filesystem
probe, readiness entry, timer or extra shutdown budget is created.

Enabled configuration validates:

- `INVOICE_PDF_RENDERER_REVISION` through `pdfTrustedRendererRevision`.
- `INVOICE_PDF_BLOB_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY,SECRET_KEY}` and separate read-only
  `INVOICE_PDF_LOGO_S3_{ENDPOINT,BUCKET,REGION,ACCESS_KEY,SECRET_KEY}` using a shared strict S3
  schema (HTTP(S) origin with no userinfo/path/query/fragment, explicit region with no fallback,
  nonblank un-trimmed credentials). Identical access keys and identical canonical `(origin, bucket)`
  pairs are rejected.
- The existing `MEDICAL_MASTER_KEY_V<n>` ring and `MEDICAL_KEY_VERSION` via `fieldCipherFromEnv`,
  translating `KeyConfigError.variable` into `ConfigurationError` without forwarding its message or
  reason.

Renderer paths, execution bounds, scheduler budgets, page sizes and pool limits stay constants, not
environment overrides.

### 2. Dedicated tenant pool without widening `DatabaseOptions`

Only after enabled configuration succeeds, the runtime constructs one dedicated pool:

```ts
createDatabase({
  url: databaseUrls.app,
  role: "eyadex_app",
  ids,
  maxConnections: 4,
  transactionTimeoutMs: 4_000,
  connectTimeoutSeconds: 2,
});
```

Four connections cover execution, heartbeat, maintenance and readiness without sharing the worker's
30-second app pool. `DatabaseOptions` is not widened (`lockTimeoutMs`, `statementTimeoutMs`,
`idleTimeoutMs`, `connectionTimeoutMs`, `applicationName` and dispatcher roles remain out of scope).
`transactionTimeoutMs` limits individual statements and idle-in-transaction waits, not whole
multi-statement wall-clock duration; its transaction-start deadline is `6,000 ms`.

### 3. Read-only `pg_catalog` baseline check and URL co-location

`verifyPdfDatabase` refuses enabled startup unless all prerequisites match migrations `0077`-`0078`:

- `assertSamePdfDatabase` compares normalized `DATABASE_URL`, `PLATFORM_DATABASE_URL` and
  `DISPATCHER_DATABASE_URL` (`postgres:`/`postgresql:`, lowercased hostname, `port || "5432"`,
  decoded database name and optional `host` query parameter). Invalid or mismatched URLs throw
  `ConfigurationError` naming the three variable names only, with zero URL leakage.
- Under `db.withNoTenant` (`eyadex_app` with `app.clinic_id = ''`), read-only `pg_catalog` queries
  verify the three ledger tables (forced RLS, app `SELECT`/`INSERT`, no app `DELETE`, no runtime
  cross-role or `PUBLIC` table-level `DELETE` via `has_table_privilege` or table-/column-level
  `SELECT`/`INSERT`/`UPDATE` via `has_any_column_privilege`, `eyadex_pdf_retention` `SELECT`/`DELETE`
  only with no table- or column-level `INSERT`/`UPDATE` via `has_any_column_privilege`, exact
  mutable-column `UPDATE` lists, and `tenant`/`retention` policies whose deparsed `pg_get_expr`
  matches the exact tenant isolation expression), the three `pdf_display_revision` columns (`bigint`,
  `NOT NULL`, app `SELECT`, no app `UPDATE`), all 15 non-internal enabled triggers (`0077` and `0078`,
  bound to exact functions, `tgtype` and column sets), `public.purge_invoice_pdf_evidence()` (`void`,
  `SECURITY DEFINER`, `search_path=pg_catalog`, safe NOLOGIN owner `eyadex_pdf_retention` with no
  memberships, `EXECUTE` for `eyadex_dispatcher` only), `public.invoice_pdf_capacity_change()` (safe
  NOLOGIN owner `eyadex_pdf_capacity`, no runtime `EXECUTE`) and `public.invoice_pdf_capacity`
  (no runtime or `PUBLIC` table-level `DELETE` or table-/column-level `SELECT`/`INSERT`/`UPDATE`).
- Objects are resolved through `pg_class`/`pg_namespace` or `to_regprocedure` so OID-based privilege
  checks never raise `42P01` on `0076`/`0077`. `eyadex_pdf_retention` existence is checked with
  `to_regrole` before calling `has_table_privilege`, so isolated `0077` clusters never raise `42704`.
- All queries were verified allowed by `statement-guard.ts` and executed as real `eyadex_app` LOGIN
  on PostgreSQL 18.7 (`0078`, `0077` and `0076`).
- `platform.withNoTenant` runs `SELECT id FROM public.clinics LIMIT 0` and `dispatcher.ping()`
  proves the dispatcher LOGIN separately without widening `DispatcherOutbox` or executing purge.

### 4. Native prerequisites and progressive ownership

Before starting work, enabled startup verifies:

- Linux core-dump policy via `assertPdfDumpPolicy` from `@eyadex/invoice-pdf/runtime`.
- Absolute, NUL-free, canonical (`realpath`-equal) trusted paths: `/app/assets/invoice-pdf/render.mjs`
  plus its sibling modules (`template.mjs`, `bind.mjs`, `page-order.mjs`), `/app/assets/fonts` with
  `Amiri-Regular.ttf` and `Amiri-Bold.ttf`, executable `/usr/local/bin/typst` and
  `/usr/local/bin/qpdf-memory`, and searchable non-writable `/pdf-root`.
- Writable private temporary space under canonical `node:os.tmpdir()`, distinct from `/pdf-root`:
  `mkdtemp` (`0700` on Linux), exclusive `wx` file (`0600` on Linux), synthetic byte write, close,
  unlink and `rmdir`. Any partial or cleanup failure fails startup cleanly.
- One `TypstPdfModelRenderer(WORKER_PDF_PATHS, 30_000)` and separate `S3PdfBlobs` / `S3PdfLogos`
  clients, awaiting `blobs.verifyBucket(signal)` (unversioned only; no logo listing or synthetic GET).

`openPdfRuntimeResources` checks `signal.aborted` before and after every await, records every owned
handle immediately, and settles every owned handle once via `Promise.allSettled` without closing
borrowed `platform` or `outbox`. On startup error or abort, `releaseOwned` rejections are swallowed
so the primary error is preserved (`===`). During shutdown (PR 3), `resources.close()` propagates
`Error("pdf_resource_release_failed")` after settling all handles so the supervisor reports an
unclean drain without raw `cause` or `AggregateError`.

### 5. Fair multi-cursor scheduling, diagnostics and shutdown supervision (PR 2 and PR 3)

- `PgPdfClinicFinder` pages `public.clinics.id` in ascending UUID keyset order (max 25 IDs/page)
  inside `platform.withNoTenant`, returning IDs only after the transaction resolves. Suspended,
  expired and finance-disabled clinics remain discoverable so their queued work reaches cancellation.
- **PR 2a (`P4b-3d.2a`)** introduces `pdf-schedule-policy.ts`, independent `PdfClinicCursor`
  instances, `PdfLoop` (non-overlapping serialized ticks with 10 ms continuation yield and bounded
  backoff), a single-slot `createPdfJobPoller` calling `runNextPdfJob` exclusively, and fixed
  `INVOICE_PDF_LOG_EVENTS` allowlist messages in `shared/log-events.ts` with `pdf-log.ts`
  projecting explicit primitive fields only under `invoicePdf` (integers capped at `9_999_999` with
  a `capped` boolean; forbidding raw errors, causes, `original`, SQL, stderr, paths, URLs, IDs,
  records, buffers or credentials). `spoolLeftBehind=true` stops accepting new work and notifies the
  supervisor via `onRetired()` under `"invoice pdf spool cleanup failed"` without altering a
  succeeded document outcome or claiming the renderer retired; `uploadLeftUnresolved=true` alone
  logs `"invoice pdf evidence alert"` without retiring.
- **PR 2b (`P4b-3d.2b`)** introduces `sweepPage`/`scanPage` (keeping full `sweep()`/`scan()`
  intact), the pre-`settleJob` abort guard, `pdf-evidence-lane.ts`, `schedule-pdf-evidence.ts`,
  read-only `PdfProbePass` aggregation, a separate hourly purge loop calling
  `purgeInvoicePdfEvidence` once per tenant turn, and `A2.12` volume/delay measurements.
- **PR 3 (`P4b-3d.3`)** extracts `shared/worker-shutdown.ts` and `shared/start-worker.ts`, keeping
  `main.ts` and `worker.ts` within 300 lines. `invoice-pdfs.ts` separates `start(signal)` (open,
  verify and compose loops without timers) from `activate()` (start the 3 loops only after `listen()`
  succeeds), exposes optional `invoicePdf` readiness only when enabled (rechecking stopping state
  after `resources.ping()`), and `poll-pdf-jobs.ts` checks `if (signal.aborted) return STOP;` right
  after `await cursor.next(signal)`. `shared/worker-shutdown.ts` replaces Nest's
  `worker.enableShutdownHooks()` (Nest 12's signal hook calls `process.exit(0)` under
  `useProcessExit: true`, racing retirement exit `1`), installs persistent `process.on("SIGTERM" |
"SIGINT")` handlers, and wraps `createWorker`'s returned app in an outer `Proxy` intercepting
  `close(signal?: string)` synchronously without mutating Nest's internal proxy. Disabled limits stay
  30 s drain / 45 s watchdog; enabled limits are 75 s drain / 90 s watchdog (requiring externally
  verified supervisor grace above 90 s before activation). Stop requests latch synchronously, arm one
  referenced watchdog (including on in-process `retire()` without an external signal), drain all
  started work via settled promises, and exit `1` under `useProcessExit` on retirement or unclean
  drain even when racing `SIGTERM`. `main.ts` exports testable `bootWorker(env, options?)`. All new
  and modified modules under `apps/worker/src/shared/` stay domain-free; the 4 pre-existing legacy
  cross-domain files (`s3-pdf-blobs.ts`, `s3-pdf-logos.ts`, `s3-export-blobs.ts`,
  `named-platform-sender.ts`) are frozen in a shrinking allowlist enforced by
  `worker-boundaries.spec.ts` so PR 3 touches zero unrelated F3 or mail code.

## Consequences

- Each PR stays well under the 5,000-line ceiling and is independently verifiable with real
  PostgreSQL 18.7 LOGIN roles while keeping `INVOICE_PDFS_ENABLED=false`.
- `verifyPdfDatabase` proves deployed metadata and role boundaries from the app LOGIN, while URL
  co-location enforces that all three pools target the same normalized database. Actual deployment
  co-location, IAM logo read scope, conditional PUTs, definitive absence semantics, container stop
  grace above 90 s, volume measurements and full P5 request-to-download verification remain
  pre-activation gates.

# P4b-2 — invoice PDF worker renderer (disabled)

| Field   | Value                                                                         |
| ------- | ----------------------------------------------------------------------------- |
| Slice   | P4b-2 of the invoice PDF worker line                                          |
| Base    | `T3-CODE/p4b1-invoice-pdf-publication` head `0a21b7d1` (P4b-1, draft PR #190) |
| Branch  | `T3-CODE/p4b2-invoice-pdf-renderer`                                           |
| Status  | plan only; nothing implemented                                                |
| Release | HOLD stays; no staging migration, no deployment, no merge request             |

## Decisions

| Decision              | Choice                                                                                                                                                                                                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where rendering runs  | In the worker, behind `INVOICE_PDFS_ENABLED` at the composition root (P4b-3). P4b-2 wires nothing.                                                                                                                                                                         |
| Worker render bound   | **30 s**. The job's execution deadline is 60 s from the claim and cannot be extended (`heartbeatPdfJob` caps `lease_until` at `deadline_at`), so a render that used the whole 60 s could never publish. Half the deadline leaves room for sealing, upload and publication. |
| Runtime ceiling       | `MemoryPdfProcess` keeps **5 s as its default** and raises its **ceiling to 60 s** (ADR-0038's approved worker execution bound). The API adapter passes no limits, so the synchronous API path is unchanged.                                                               |
| Size overflow         | A third `PdfProcessError` code, `pdf_size_limit`, raised **only** when the child's output passes `outputBytes`. Timeout, non-zero exit, early exit and a missing binary stay `pdf_render_failed`.                                                                          |
| Invalid model         | The model builder's `pdf_model_invalid` maps to the existing terminal `invalid_model`.                                                                                                                                                                                     |
| Other render failures | A new `pdf_render_failed` cause maps to the retryable `store_unavailable` with its own log code, so an oversize document is no longer retried as a store outage.                                                                                                           |
| Assets                | The worker image copies the API-owned `apps/api/assets/invoice-pdf/*.mjs` and `apps/api/assets/fonts` **from the same repository files**. Nothing moves, nothing is duplicated in the repository, and the native recipe stays in `build-native.sh`.                        |
| Logo                  | P4b-2 reads `logo_blob_key` and renders **without** a logo: the worker has no medical-blob store and `PdfBlobStore` has no `get`. The logo path is a P4b-3 item.                                                                                                           |
| Registration          | None. No `main.ts`, no Nest module, no config key, no log event, no HTTP route, no workflow change beyond the image checks, no activation.                                                                                                                                 |
| Database              | No SQL and no migration. Read-only `SELECT`s as `eyadex_app` inside one `withTenant` transaction.                                                                                                                                                                          |
| Dependencies          | One workspace dependency (`@eyadex/invoice-pdf`) on `apps/worker`; no external package, no supply-chain override.                                                                                                                                                          |
| Version check         | The reader filters on `invoices.version = invoice_version`; a moved version answers `stale` instead of rendering a stale invoice.                                                                                                                                          |

## Scope

| Slice     | Content                                                                                                       | Status              |
| --------- | ------------------------------------------------------------------------------------------------------------- | ------------------- |
| P4b-1     | Upload allocation, private object store, publication to `ready`, failure-code mapping                         | Done, draft PR #190 |
| **P4b-2** | Runtime contract for a worker bound, RLS render-input readers, the worker renderer port/adapter, worker image | **This plan**       |
| P4b-3     | Per-clinic poller, platform sweeper, `INVOICE_PDFS_ENABLED` config, `main.ts` wiring, logo bytes, log events  | Outlined only       |
| P5        | Artifact read + currentness re-check, permissioned download, `pdf_pending`, web states                        | Separate plan       |

## Global constraints

- At most 300 lines per file. Arabic JSDoc with `@param` and `@returns` on every exported declaration under
  `domain/**` and every method in `ports/**`; identifiers stay English, spelled exactly as in the code.
- Every tenant access through `withTenant(clinicId, tx => …)`; the raw Drizzle client is never exported.
  Production reads run as `eyadex_app`; the owner role only seeds and inspects tests.
- No patient data in logs, argv, temp files or caches; no document bytes, child stderr, paths or native
  exception text in any error. Child stderr stays discarded and the child environment stays empty.
- No `db/sql` file, no migration, no `apps/api` **TypeScript source** change. The only API-side edits are
  `apps/api/assets/invoice-pdf/render.mjs` (its deadline), `apps/api/assets/invoice-pdf/README.md` (the
  limits paragraph) and two assertions in `apps/api/src/modules/billing/__tests__/pdf-process.spec.ts`.
- Nothing may be imported by the production composition: `apps/worker/src/main.ts` and `worker.ts` stay
  free of `invoice-pdfs` rendering imports.
- No new external dependency, no supply-chain override, no secret, token, password or real phone number in
  code, tests or comments.
- Every deadline that the database owns comes from `clock_timestamp()`. The renderer's bound is a constant
  passed by the caller, never a clock read.

## File map

**`packages/invoice-pdf`** (modified — outside `apps/worker`, required by the bound and the error contract)

- `src/runtime/pdf-process.ts` — split the default limits from the ceiling (default 5 s, ceiling 60 s);
  add the `pdf_size_limit` code for an output overflow.
- `src/runtime/typst-invoice-pdf.ts` — accept optional limits, pass them to the process, forward
  `executionMs` in the job JSON.
- `src/runtime/index.ts` — export the limits type.
- `src/runtime/pdf-process-limits.spec.ts` _(new)_ — the changed behaviour only; the API suite keeps the rest.
- `src/runtime/typst-invoice-pdf.spec.ts` — the job JSON carries `executionMs`; limits reach the process.

**`apps/api/assets/invoice-pdf`** (modified)

- `render.mjs` — the child deadline comes from `config.executionMs` (integer 1..60 000), default 5 000.
- `README.md` — the limits paragraph states the default, the ceiling and the `pdf_size_limit` code.

**`apps/api/src/modules/billing/__tests__/pdf-process.spec.ts`** (modified — two assertions)

- the overflow case expects `pdf_size_limit`; the ceiling case expects `executionMs: 60001` to throw.

**`apps/worker`** (new unless marked)

- `package.json` _(modified)_ — `"@eyadex/invoice-pdf": "workspace:*"`; `pnpm-lock.yaml` follows.
- `src/invoice-pdfs/ports/pdf-render-inputs.ts` — the snapshot reader port and its answer.
- `src/invoice-pdfs/ports/pdf-model-renderer.ts` — the model renderer port.
- `src/invoice-pdfs/persistence/pg-pdf-render-inputs.ts` — one `withTenant` transaction.
- `src/invoice-pdfs/rendering/pdf-render-failure.ts` — renderer/builder error → `PdfCauseError`.
- `src/invoice-pdfs/rendering/typst-pdf-model-renderer.ts` — the adapter over `TypstInvoicePdfRenderer`.
- `src/invoice-pdfs/domain/pdf-artifact.ts` _(modified)_ — the `pdf_render_failed` cause and log code.
- `src/invoice-pdfs/domain/pdf-artifact.spec.ts` _(modified)_.
- `src/invoice-pdfs/rendering/pdf-render-failure.spec.ts`, `rendering/typst-pdf-model-renderer.spec.ts`.
- `src/invoice-pdfs/__tests__/pdf-render-fixtures.ts` — its own module; `pdf-job-fixtures.ts` is at 285 lines.
- `src/invoice-pdfs/__tests__/pdf-render-inputs.db.spec.ts`.
- `Dockerfile` _(modified)_ — the `pdf-tools` stage, native libraries, `/pdf-root`, fonts, the launcher entrypoint.

**`docker/` and CI**

- `docker/tests/pdf-worker-toolchain.mjs` _(new)_ — the in-image check for the worker image.
- `.github/workflows/ci.yml` _(modified)_ — `worker-image` gains the architecture rejection and the two in-image checks.

**Docs**

- `docs/adr/0039-worker-pdf-toolchain-assets.md` _(new)_.
- `docs/adr/0037-bilingual-server-pdf.md` _(modified)_ — an amendment pointing at ADR-0039.
- `CLAUDE.architecture.md` _(modified)_ — the worker owns its render-input reads and consumes the shared assets.
- `docs/specs/finance-f1-pdf-design.md` _(modified)_ — §4 gains the worker bound and the storage key already in the ledger.
- This plan.

## Task 1 — the runtime contract

- [ ] **Step 1: Write the failing specs.**
  - `packages/invoice-pdf/src/runtime/pdf-process-limits.spec.ts`:
    1. a default instance keeps `executionMs` 5 000, `queueMs` 2 000, `outputBytes` 5 242 880, `cleanupMs` 1 000 —
       proved by a child that sleeps past 5 s being killed while a 100 ms child succeeds;
    2. `{ executionMs: 60_000 }` is accepted and `{ executionMs: 60_001 }`, `{ executionMs: 0 }`,
       `{ executionMs: 1.5 }` are refused with `pdf_render_failed`;
    3. an output overflow rejects `pdf_size_limit`, while a timeout, a non-zero exit and a missing binary
       still reject `pdf_render_failed`;
    4. an instance that already failed a cleanup refuses new work with `pdf_render_failed`.
  - `packages/invoice-pdf/src/runtime/typst-invoice-pdf.spec.ts`: the argv JSON carries
    `executionMs: <the constructor limit>`, and the constructor forwards its limits to the process.
- [ ] **Step 2: Run and confirm the missing behaviour.** `pnpm --filter @eyadex/invoice-pdf test`.
- [ ] **Step 3: Implement.**
  - `pdf-process.ts`: `const defaults` (5 000 / 2 000 / 5 MiB / 1 000) and `const ceiling`
    (60 000 / 2 000 / 5 MiB / 1 000); the constructor merges over `defaults` and validates against
    `ceiling`; `execute` sets an `overflow` flag when `size > limits.outputBytes` and rejects
    `new PdfProcessError(overflow ? "pdf_size_limit" : "pdf_render_failed", code ?? undefined)`.
    Export the limits type as `PdfProcessLimits`.
  - `typst-invoice-pdf.ts`: `constructor(paths: TypstPdfRuntimePaths, limits: Partial<PdfProcessLimits> = {})`,
    `private readonly process = new MemoryPdfProcess(limits)`, and
    `executionMs: <the effective limit>` inside the argv JSON. The effective limit must be read from the
    process, not recomputed — expose a `readonly limits` getter on `MemoryPdfProcess`.
  - `render.mjs`: `const executionMs = Number.isInteger(config.executionMs) && config.executionMs > 0 && config.executionMs <= 60000 ? config.executionMs : 5000;` then `const deadline = Date.now() + executionMs;`.
  - `apps/api/assets/invoice-pdf/README.md`: the limits paragraph.
  - `apps/api/src/modules/billing/__tests__/pdf-process.spec.ts`: the overflow case expects
    `pdf_size_limit`; the ceiling case uses `60001`.
- [ ] **Step 4: Re-run and commit.** `pnpm --filter @eyadex/invoice-pdf test`,
      `pnpm --filter @eyadex/api test`, then `feat(invoice-pdf): bound a worker render and name a size overflow`.

## Task 2 — render-input readers under RLS

- [ ] **Step 1: Write the failing database spec.** `__tests__/pdf-render-inputs.db.spec.ts` with
      `__tests__/pdf-render-fixtures.ts` (its own module: one clinic with a branch, a patient, an invoice with
      two lines, a line discount, an invoice discount and a tax line; a second clinic with the same shape).
      Cases:
  1. a live invoice at the leased version answers `ready` with the whole snapshot — number, status,
     issued date, currency and exponent, the four money strings, `invoiceDiscount`, `voidReason`,
     `voidedAt`, `version`, branch names, both line rows in position order with their discounts, the
     clinic header (`clinicAr`, `clinicEn`, `timezone`, `address`, `phone`, `commercialRegNo`), the
     patient display name and `logoKey`;
  2. an archived line is absent and the order is by `position`;
  3. a version that moved answers `stale` and reads nothing else;
  4. an invoice of the other clinic answers `stale` (RLS negative: the row exists for the other clinic);
  5. the reader opens exactly one tenant transaction and takes no lock (`pg_locks` shows none for the
     invoice row after the read);
  6. a void invoice answers `ready` with `voidReason` and `voidedAt` set.
- [ ] **Step 2: Run and confirm the missing module failure.**
      `pnpm --filter @eyadex/worker test:db -- src/invoice-pdfs/__tests__/pdf-render-inputs.db.spec.ts`.
- [ ] **Step 3: Implement.** `ports/pdf-render-inputs.ts`:

  ```ts
  export interface PdfRenderSnapshot {
    readonly invoice: Invoice;
    readonly header: InvoicePdfHeader;
    readonly patientName: string;
    readonly logoKey: string | null;
  }
  export type PdfRenderInputsAnswer =
    { readonly kind: "ready"; readonly snapshot: PdfRenderSnapshot } | { readonly kind: "stale" };
  export interface PdfRenderInputs {
    read(clinicId, invoiceId, invoiceVersion): Promise<PdfRenderInputsAnswer>;
  }
  ```

  `persistence/pg-pdf-render-inputs.ts` — one `db.withTenant(clinicId, …)`:

  ```sql
  SELECT i.id, i.number, i.status, i.source, i.source_id, i.branch_id,
    b.name_ar AS branch_name_ar, b.name_en AS branch_name_en, i.patient_id,
    to_char(i.issued_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS issued_at,
    i.currency, i.currency_exponent, i.subtotal_minor::text, i.discount_minor::text, i.tax_rate_bp,
    i.tax_minor::text, i.total_minor::text, i.invoice_discount, i.void_reason,
    to_char(i.voided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS voided_at, i.version,
    c.name_ar AS clinic_ar, c.name_en AS clinic_en, c.timezone, c.commercial_reg_no,
    c.logo_blob_key, b.address, b.phone, p.full_name
  FROM invoices i
  JOIN branches b ON b.clinic_id = i.clinic_id AND b.id = i.branch_id
  JOIN clinics c ON c.id = i.clinic_id
  JOIN patients p ON p.clinic_id = i.clinic_id AND p.id = i.patient_id
  WHERE i.clinic_id = ${clinicId} AND i.id = ${invoiceId} AND i.version = ${invoiceVersion}
  ```

  then, only when the row exists:

  ```sql
  SELECT position, kind, service_id, provider_id, description_ar, description_en, quantity,
    unit_price_minor::text, line_discount, line_total_minor::text
  FROM invoice_lines
  WHERE clinic_id = ${clinicId} AND invoice_id = ${invoiceId} AND archived_at IS NULL
  ORDER BY position
  ```

  Zero invoice rows ⇒ `stale`. The `Invoice` object omits `settlement` (optional in the contract); the
  money stays the stored strings and the reader performs no arithmetic.

- [ ] **Step 4: Re-run and commit.** `feat(worker): read invoice render inputs under RLS`.

## Task 3 — the worker renderer port, adapter and failure translation

- [ ] **Step 1: Write the failing specs.**
  - `domain/pdf-artifact.spec.ts`: a `pdf_render_failed` cause maps to `store_unavailable` with the
    `pdf_render_failed` log code, and every other cause keeps its mapping.
  - `rendering/pdf-render-failure.spec.ts`: `pdf_busy` → `pdf_busy`; `pdf_size_limit` → `pdf_size_limit`;
    `pdf_render_failed` and `PdfCleanupError` → `pdf_render_failed`; an `Error("pdf_model_invalid")` →
    `pdf_invalid_model`; a `ConfigurationError` and an unknown error are rethrown unchanged; every
    translated error keeps the original as `cause` and carries no document text.
  - `rendering/typst-pdf-model-renderer.spec.ts`: the adapter passes the model through unchanged and
    translates a rejected render into the mapped cause; a relative path in the trusted paths is refused
    at construction with `pdf_render_failed`.
- [ ] **Step 2: Run and confirm the missing module failure.** `pnpm --filter @eyadex/worker test`.
- [ ] **Step 3: Implement.**
  - `ports/pdf-model-renderer.ts`:

    ```ts
    export interface PdfModelRenderer {
      render(model: InvoicePdfModel): Promise<Uint8Array>;
    }
    ```

  - `domain/pdf-artifact.ts`: add `pdf_render_failed` to the causes and to the log codes, and map it to
    `{ code: "store_unavailable", logCode: "pdf_render_failed" }`.
  - `rendering/pdf-render-failure.ts`: `pdfRenderFailure(error: unknown): never` — a `PdfProcessError`
    maps by its code, an `Error` whose message is `pdf_model_invalid` maps to `pdf_invalid_model`, and
    anything else is rethrown as it came.
  - `rendering/typst-pdf-model-renderer.ts`: `constructor(paths: TypstPdfRuntimePaths, executionMs: number)`
    builds `new TypstInvoicePdfRenderer(paths, { executionMs })`; `render` calls it with no logo
    preparation and wraps every rejection in `pdfRenderFailure`. The adapter reads no environment
    variable; the paths and the bound are constructor arguments.
- [ ] **Step 4: Re-run and commit.** `feat(worker): render an invoice model behind a worker port`.

## Task 4 — the worker image and its checks

- [ ] **Step 1: Write the failing image check.** `docker/tests/pdf-worker-toolchain.mjs`, mirroring
      `docker/tests/pdf-toolchain.mjs`: non-root, no `/app/src`, no `build-native.sh`/`qpdf-memory.cc` in the
      image, `Max core file size 0 0 bytes`, the four licence files, the two Amiri hashes, pinned
      `typst 0.15.1` and `qpdf 12.3.2`, one synthetic render through `/app/assets/invoice-pdf/render.mjs`,
      `%PDF-`, at most 5 MiB, one ordered page and embedded fonts — with the model imported from the deployed
      workspace package instead of the API's `dist`.
- [ ] **Step 2: Build and confirm the check fails on the current image.**
      `docker build -f apps/worker/Dockerfile -t eyadex-worker:ci .` then run the check.
- [ ] **Step 3: Implement.**
  - `apps/worker/Dockerfile`: a `pdf-tools` stage identical in recipe to the API's (pinned
    `node:24-alpine@sha256:44fce696…`, `TARGETARCH=amd64` gate, `build-native.sh`); the runtime stage adds
    `libstdc++ libcrypto3 zlib libjpeg-turbo tini`, `/pdf-root` (mode 555), the four binaries,
    `libqpdf.so*`, the licences, `apps/api/assets/invoice-pdf/*.mjs` and `apps/api/assets/fonts` under
    `/app/assets`, the `sha256sum -c SHA256SUMS` step, and
    `ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/pdf-limit-launcher"]` with
    `CMD ["/usr/local/bin/node", "--conditions=eyadex-runtime", "dist/main.js"]` (an absolute node path:
    the launcher `execv`s its first argument and does not search `PATH`).
  - `.github/workflows/ci.yml`: the `worker-image` job gains the arm64 rejection
    (`--target pdf-tools --build-arg TARGETARCH=arm64` must print
    `invoice_pdf_unsupported_architecture`) and the two in-image runs
    (`pdf-fonts.test.mjs` and `pdf-worker-toolchain.mjs`, both `--network none --read-only`).
- [ ] **Step 4: Re-run and commit.** `feat(worker): package the PDF toolchain in the worker image`.

## Task 5 — records, full verification and the draft PR

- [ ] **Step 1: Records.**
  - `docs/adr/0039-worker-pdf-toolchain-assets.md`: context (the worker's render needs the same pinned
    native toolchain and fonts), decision (the worker image consumes the API-owned asset files from the
    same repository paths; the recipe stays in `build-native.sh`; the launcher entrypoint is mandatory
    because `assertPdfDumpPolicy` fails closed without it), consequences (two images build the same
    recipe; a change to an asset lands in both; the worker still renders no logo in this slice).
  - `docs/adr/0037-bilingual-server-pdf.md`: an amendment section pointing at ADR-0039 for the worker
    image and at ADR-0038 for the 60 s job bound; the API's own 5 s default and its asset ownership are
    unchanged.
  - `CLAUDE.architecture.md`: the worker owns its render-input reads and its renderer adapter; the
    native/template assets stay API-owned files that the worker image copies.
  - `docs/specs/finance-f1-pdf-design.md` §4: the worker bound (30 s render inside the 60 s job
    deadline) and the ledger's storage key (`clinic/<clinicId>/invoice-pdfs/<jobId>/<uploadId>`), which
    supersedes the `invoices/<clinic>/<invoice>/v<version>.pdf` sketch.
- [ ] **Step 2: Full verification.** `pnpm --filter @eyadex/worker typecheck | lint | test | test:db | build`,
      `pnpm --filter @eyadex/invoice-pdf typecheck | lint | test | build`,
      `pnpm --filter @eyadex/api typecheck | lint | test`, Prettier on the changed files, `git diff --check`,
      and a diff scope check: no `db/sql`, no `main.ts`, no lockfile entry beyond the workspace dependency.
- [ ] **Step 3: Guards.** Run `clean-code-guard` and `test-guard` over the changed code; fix every
      blocking finding and re-run the affected gates.
- [ ] **Step 4: Commit and deliver.** `docs(pdf): record the worker renderer slice`, then a draft PR
      against `T3-CODE/p4b1-invoice-pdf-publication`. No merge request, no HOLD lift, no staging migration.

## Open items for later slices

1. **The logo.** P4b-2 renders without it. P4b-3 needs a worker medical-blob source, the 1 MiB and
   magic-byte validation, and the private per-render `--root` with single-owner disposal that
   `apps/api/src/modules/billing/rendering/pdf-logo-file.ts` implements.
2. **The poller's concurrency against the renderer's own bound.** One `TypstInvoicePdfRenderer` admits
   two pipelines; the job ledger admits 100 globally and 10 per clinic. P4b-3 must pick the number of
   renderer instances and prove the image's memory holds it.
3. **A poisoned renderer instance.** `PdfCleanupError` and an unconfirmed process-group exit make an
   instance refuse all further work; P4b-3 must recreate it and must not treat that as a job failure.
4. **A render cannot be aborted.** `MemoryPdfProcess.runPrepared` takes no `AbortSignal`, so a lost
   lease during a render only shows up at publication, where the post-lock recheck refuses it.
5. **The 30 s render bound is a slice decision, not an ADR number.** ADR-0038 fixes the 60 s job bound;
   the 30 s render bound and the 60 s runtime ceiling are recorded here and in ADR-0039.
6. **The API's effective bound is asserted nowhere.** The API adapter passes no limits and therefore
   keeps 5 s, and Task 1's package spec proves the default — but no API-level test pins the adapter's own
   bound. A future API slice should.
7. **The model builder rejects more than 50 lines and blank patient names.** Those are `invalid_model`
   (terminal) for the worker; the admission path in the API is what should refuse them earlier.

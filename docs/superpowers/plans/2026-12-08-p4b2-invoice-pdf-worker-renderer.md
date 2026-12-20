# P4b-2 — invoice PDF worker renderer (disabled)

| Field   | Value                                                                         |
| ------- | ----------------------------------------------------------------------------- |
| Slice   | P4b-2 of the invoice PDF worker line                                          |
| Base    | `T3-CODE/p4b1-invoice-pdf-publication` head `0a21b7d1` (P4b-1, draft PR #190) |
| Branch  | `T3-CODE/p4b2-invoice-pdf-renderer`                                           |
| Status  | plan only; nothing implemented                                                |
| Release | HOLD stays; no staging migration, no deployment, no merge request             |

## Decisions

| Decision              | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where rendering runs  | In the worker, behind `INVOICE_PDFS_ENABLED` at the composition root (P4b-3). P4b-2 wires nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Worker render bound   | **30 s**. The job's execution deadline is 60 s from the claim and cannot be extended (`heartbeatPdfJob` caps `lease_until` at `deadline_at`), so a render that used the whole 60 s could never publish. 30 s + 2 s queue + 1 s cleanup leaves 27 s for sealing, upload and publication.                                                                                                                                                                                                                                                                                                                                |
| Runtime ceiling       | `MemoryPdfProcess` keeps **5 s as its default** and raises its **ceiling to 60 s** (ADR-0038's approved worker execution bound). The API adapter passes no limits, so the synchronous API path is unchanged — and the API spec pins that.                                                                                                                                                                                                                                                                                                                                                                              |
| Size overflow         | A third `PdfProcessError` code, `pdf_size_limit`. It must be reachable in production: `render.mjs` caps its own PDF steps at `maxBuffer = 5 MiB`, so an oversize document dies inside the child with exit 1 and the parent can never see an overflow. `render.mjs` therefore takes `outputBytes` from the argv JSON, raises those two steps' `maxBuffer` above the contract, checks the produced bytes itself, and exits with the **sentinel code 21**; `TypstInvoicePdfRenderer.render` maps `PdfProcessError("pdf_render_failed", 21)` to `pdf_size_limit`. The parent's own stdout overflow stays `pdf_size_limit`. |
| Invalid model         | The model builder's `pdf_model_invalid` maps to the existing terminal `invalid_model`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Other render failures | A new `pdf_render_failed` cause maps to the retryable `store_unavailable` with its own log code. A new `pdf_renderer_unavailable` cause does the same for `PdfCleanupError`, which Task 1 also raises when an instance is already unavailable.                                                                                                                                                                                                                                                                                                                                                                         |
| Assets                | The worker image copies the API-owned `apps/api/assets/invoice-pdf/*.mjs` and `apps/api/assets/fonts` **from the same repository files**. Nothing moves, nothing is duplicated in the repository, and the native recipe stays in `build-native.sh`.                                                                                                                                                                                                                                                                                                                                                                    |
| Logo                  | P4b-2 reads `logo_blob_key` and renders **without** a logo: the worker has no medical-blob store and `PdfBlobStore` has no `get`. The logo path is a P4b-3 item and gates activation.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Registration          | None. No `main.ts`, no Nest module, no config key, no log event, no HTTP route, no workflow change beyond the image checks, no activation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Database              | No SQL and no migration. One `SELECT` statement as `eyadex_app` inside one `withTenant` transaction, with no row lock.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Dependencies          | One workspace dependency (`@eyadex/invoice-pdf`) on `apps/worker`; no external package, no supply-chain override.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Identity check        | The reader filters on `invoices.version = invoice_version` **and** on the three guarded display revisions carried by the job's `render_revision`; anything else answers `stale`.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Atomic snapshot       | Invoice, header, patient name and the ordered active lines come from **one statement**, so the totals and the lines cannot come from two committed versions.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Scope

| Slice     | Content                                                                                                       | Status              |
| --------- | ------------------------------------------------------------------------------------------------------------- | ------------------- |
| P4b-1     | Upload allocation, private object store, publication to `ready`, failure-code mapping                         | Done, draft PR #190 |
| **P4b-2** | Runtime contract for a worker bound, RLS render-input readers, the worker renderer port/adapter, worker image | **This plan**       |
| P4b-3     | Per-clinic poller, platform sweeper, `INVOICE_PDFS_ENABLED` config, `main.ts` wiring, logo bytes, log events  | Outlined only       |
| P5        | Artifact read + currentness re-check, permissioned download, `pdf_pending`, web states                        | Separate plan       |

## Global constraints

- At most 300 lines per file. Arabic JSDoc with `@param` and `@returns` on every exported declaration under
  `domain/**` and every method in `ports/**`; a doc comment moves in the same commit as the code it describes.
- Every tenant access through `withTenant(clinicId, tx => …)`; the raw Drizzle client is never exported.
  Production reads run as `eyadex_app`; the owner role only seeds and inspects tests.
- No patient data in logs, argv, temp files or caches; no document bytes, child stderr, paths or native
  exception text in any error. Child stderr stays discarded and the child environment stays empty.
- No `db/sql` file, no migration, no `apps/api` **TypeScript source** change. The only API-side edits are
  `apps/api/assets/invoice-pdf/render.mjs`, `apps/api/assets/invoice-pdf/qpdf-memory.cc`,
  `apps/api/assets/invoice-pdf/README.md`,
  `apps/api/src/modules/billing/__tests__/pdf-process.spec.ts` and
  `apps/api/src/modules/billing/__tests__/typst-invoice-pdf.spec.ts`.
- Nothing may be imported by the production composition: `apps/worker/src/main.ts` and `worker.ts` stay
  free of `invoice-pdfs` rendering imports.
- No new external dependency, no supply-chain override, no secret, token, password or real phone number in
  code, tests or comments (fixtures use synthetic placeholders only).
- Every deadline that the database owns comes from `clock_timestamp()`. The renderer's bound is a constant
  passed by the caller, never a clock read.

## File map

**`packages/invoice-pdf`** (modified — outside `apps/worker`, required by the bound and the error contract)

- `src/runtime/pdf-process.ts` — split the default limits from the ceiling (default 5 s, ceiling 60 s);
  expose `readonly limits`; add the `pdf_size_limit` code for an output overflow; raise `PdfCleanupError`
  when an instance is already unavailable.
- `src/runtime/typst-invoice-pdf.ts` — accept optional limits, pass them to the process, forward
  `executionMs` and `outputBytes` in the argv JSON, map the sentinel exit code to `pdf_size_limit`.
- `src/runtime/index.ts` — export the limits type.
- `src/runtime/pdf-process-limits.spec.ts` _(new)_ — the changed behaviour only; the API suite keeps the rest.
- `src/runtime/typst-invoice-pdf.spec.ts` — the argv JSON carries both numbers and the sentinel maps.

**`apps/api/assets/invoice-pdf`** (modified)

- `render.mjs` — the child deadline and the PDF bound come from `config.executionMs` / `config.outputBytes`
  (a present-but-invalid value is a fatal configuration error, not a silent default); the sentinel exit code.
- `qpdf-memory.cc` — the memory bridge's oversize final PDF returns the **sentinel exit code 21** instead of
  the generic 2, so the terminal classification survives the native cap. The research copy under
  `docs/superpowers/plans/evidence/2026-11-04-pdf-reproduction/` is a dated reproduction artefact and stays
  unchanged; the production image is the one `docker/tests/pdf-toolchain.mjs` proves.
- `README.md` — the limits paragraph.

**`apps/api/src/modules/billing/__tests__/`** (modified — assertions only, plus one cross-platform spawn)

- `pdf-process.spec.ts` — the overflow case expects `pdf_size_limit`; the ceiling case uses `60001`; the
  missing-binary case asserts the fixed code.
- `typst-invoice-pdf.spec.ts` — the argv JSON gains `executionMs: 5000` and `outputBytes: 5_242_880`, and a
  new parameterised case spawns `render.mjs` to prove exit `4` for eight invalid contracts with empty
  stdout and stderr. It needs no native tool, so it runs on every platform.

**`apps/worker`** (new unless marked)

- `package.json` _(modified)_ — `"@eyadex/invoice-pdf": "workspace:*"` and `"files": ["dist"]`;
  `pnpm-lock.yaml` follows.
- `src/invoice-pdfs/ports/pdf-render-inputs.ts` — the snapshot reader port and its answer.
- `src/invoice-pdfs/ports/pdf-model-renderer.ts` — the model renderer port.
- `src/invoice-pdfs/persistence/pg-pdf-render-inputs.ts` — one `withTenant`, one statement.
- `src/invoice-pdfs/domain/pdf-render-revision.ts` — the job's `render_revision` against the three revisions.
- `src/invoice-pdfs/domain/pdf-artifact.ts` _(modified)_ — the `pdf_render_failed` and
  `pdf_renderer_unavailable` causes and their log codes.
- `src/invoice-pdfs/domain/pdf-artifact.spec.ts` _(modified)_, `domain/pdf-render-revision.spec.ts` _(new)_.
- `src/invoice-pdfs/rendering/pdf-render-failure.ts` — renderer/builder error → `PdfCauseError`.
- `src/invoice-pdfs/rendering/typst-pdf-model-renderer.ts` — the adapter over `TypstInvoicePdfRenderer`.
- `src/invoice-pdfs/rendering/pdf-render-failure.spec.ts`, `rendering/typst-pdf-model-renderer.spec.ts`.
- `src/invoice-pdfs/__tests__/pdf-render-fixtures.ts` — its own module; `pdf-job-fixtures.ts` is at 262 lines.
- `src/invoice-pdfs/__tests__/pdf-render-inputs.db.spec.ts`.
- `Dockerfile` _(modified)_ — the `pdf-tools` stage, native libraries, `/pdf-root`, fonts, the launcher entrypoint.

**`docker/` and CI**

- `docker/tests/pdf-oversize-bridge.sh` _(new)_ — a two-line stub that exits 3, so the in-image check can
  prove the child maps a step's own oversize sentinel.
- `docker/tests/pdf-toolchain.mjs` _(modified)_ — the sentinel and invalid-contract refusals of the
  production child.
- `docker/tests/pdf-worker-toolchain.mjs` _(new)_ — the in-image check for the worker image.
- `docker/tests/pdf-image-checks.sh` _(new — added during Task 4, outside the plan's own file list)_ — the
  host-side script both image jobs call: the arm64 rejection and the in-image run. It exists because the
  plan's own 16 added lines would have put `ci.yml` at 316 lines, over the 300-line cap (`CLAUDE.md` §4);
  with the script `ci.yml` is 296 lines. See "Task 4 review outcomes".
- `.github/workflows/ci.yml` _(modified)_ — `api-image` and `worker-image` call that script instead of inline
  shell, and `verify` runs the image-independent font helper.

**Docs**

- `docs/adr/0039-worker-pdf-renderer-and-toolchain.md` _(new)_.
- `docs/adr/0037-bilingual-server-pdf.md` _(modified)_ — an amendment pointing at ADR-0039.
- `CLAUDE.architecture.md` _(modified)_ — the worker owns its render-input reads and consumes the shared assets.
- `docs/specs/finance-f1-pdf-design.md` _(modified)_ — §4's bound, mechanism and storage key.
- This plan.

## Task 1 — the runtime contract

- [x] **Step 1: Write the failing specs.**
  - `packages/invoice-pdf/src/runtime/pdf-process-limits.spec.ts`:
    1. a default instance exposes `limits` `{ executionMs: 5000, queueMs: 2000, outputBytes: 5_242_880, cleanupMs: 1000 }`;
    2. `{ executionMs: 5_001 }` and `{ executionMs: 60_000 }` are accepted; `{ executionMs: 60_001 }`,
       `{ queueMs: 2_001 }`, `{ outputBytes: 5_242_881 }`, `{ cleanupMs: 1_001 }`, `{ executionMs: 0 }` and
       `{ executionMs: 1.5 }` are refused with `pdf_render_failed`;
    3. a child that writes exactly `outputBytes` resolves and one that writes `outputBytes + 1` rejects
       `pdf_size_limit` (the boundary, not a margin);
    4. a child killed at the default 5 s bound rejects `pdf_render_failed` (this case needs
       `{ timeout: 15_000 }`, because Vitest's own default is 5 000 ms);
    5. a non-zero exit and a missing binary still reject `pdf_render_failed`;
    6. after a cleanup failure, and after an unconfirmed group exit, the instance refuses **new** work with
       `PdfCleanupError`, while a size overflow and a sentinel exit stay classified even when that group exit
       is unconfirmed; a sibling pipeline that reaped its own group still receives its bytes. The group case
       spies `process.platform` to `linux` and mocks the probe, so it runs on every host.
  - `packages/invoice-pdf/src/runtime/typst-invoice-pdf.spec.ts`: the argv JSON carries
    `executionMs` and `outputBytes` from the constructor limits, and a rejected
    `PdfProcessError("pdf_render_failed", 21)` surfaces as `pdf_size_limit`; every other rejection — including
    `pdf_busy` with exit `21` and `pdf_render_failed` with exit `1`, `3` or `4` — passes through by identity.
  - `apps/api/src/modules/billing/__tests__/typst-invoice-pdf.spec.ts`: eight invalid contracts make the child
    exit `4` with empty stdout and stderr. `render.mjs` refuses before it reads stdin, so this needs no native
    tool and runs on every platform.
  - `docker/tests/pdf-toolchain.mjs`: the in-image proof of exit `21` (a real Typst PDF against
    `outputBytes: 1024`, and a step exiting `21` through `docker/tests/pdf-oversize-bridge.sh`) and of exit `4`.
- [x] **Step 2: Run and confirm the missing behaviour.** `pnpm --filter @eyadex/invoice-pdf test`.
- [x] **Step 3: Implement.**
  - `pdf-process.ts`: `const defaults` (5 000 / 2 000 / 5 242 880 / 1 000) and `const ceiling`
    (60 000 / 2 000 / 5 242 880 / 1 000); the constructor drops explicitly-undefined keys, merges over
    `defaults`, validates against `ceiling` and freezes the result; `readonly limits` returns the effective
    values; `execute` sets an `overflow` flag when `size > limits.outputBytes` and rejects
    `new PdfProcessError(overflow ? "pdf_size_limit" : "pdf_render_failed", code ?? undefined)`;
    `acquire()` rejects with `PdfCleanupError` while `unavailable`, `prepareWithinDeadline`'s timeout rejects
    the same error, and `release()` refuses its queued waiters with it **without throwing**, so a sibling's
    poisoning cannot discard this pipeline's own outcome. A dispose failure poisons the instance but never
    overwrites an existing failure, so a size overflow stays terminal. Export the limits type as
    `PdfProcessLimits`.
  - `typst-invoice-pdf.ts`: `constructor(paths: TypstPdfRuntimePaths, limits: Partial<PdfProcessLimits> = {})`,
    `private readonly process = new MemoryPdfProcess(limits)`, and `executionMs` plus `outputBytes` from
    `this.process.limits` inside the argv JSON; `render` maps a rejection whose `exitCode` is the sentinel
    `21` **and** whose `code` is `pdf_render_failed` to `new PdfProcessError("pdf_size_limit", 21)`. Its Arabic JSDoc moves in the same commit.
  - `render.mjs`:
    ```js
    const executionMs = config.executionMs === undefined ? 5000 : config.executionMs;
    const outputBytes = config.outputBytes === undefined ? 5 * 1024 * 1024 : config.outputBytes;
    if (!Number.isInteger(executionMs) || executionMs < 1 || executionMs > 60000) process.exit(4);
    if (!Number.isInteger(outputBytes) || outputBytes < 1 || outputBytes > 5 * 1024 * 1024)
      process.exit(4);
    ```
    then `const deadline = Date.now() + executionMs;`, a `PDF_HARD_CAP = 8 * 1024 * 1024` `maxBuffer` on the
    two PDF steps, and inside `run()` — **before** the generic `result.error || result.status !== 0` test,
    which would otherwise hide it — the sentinel test, gated on `outputLimit !== undefined` so a `to-json`
    step can never be mistaken for one:
    `outputLimit !== undefined && (result.error?.code === "ENOBUFS" || result.status === 21 || (result.stdout?.length ?? 0) > outputLimit)`,
    which sets a module-scope `overflowed` flag, sets `process.exitCode = 21` and throws; the outer `catch`
    leaves the sentinel alone when that flag is set. Verify the real `spawnSync` error code before relying on
    it; the byte-length check must stand alone.
  - `qpdf-memory.cc`: the memory bridge's `from-json` size cap returns the sentinel exit `21` instead of the
    generic `2`, so a final PDF above 5 MiB is still a terminal size failure rather than three retries.
    **21, not 3:** Node reserves exit codes 1 to 14 for its own internal failures, and this script runs under
    Node, so a runtime crash of the script itself must never be read as an oversize document.
  - `apps/api/assets/invoice-pdf/README.md`: the limits paragraph.
  - The two API specs: the overflow case expects `pdf_size_limit`; the ceiling case uses `60001`; the argv
    expectation gains `executionMs: 5000` and `outputBytes: 5_242_880`, which pins the API adapter's bound.
- [x] **Step 4: Re-run and commit.** `pnpm --filter @eyadex/invoice-pdf test`,
      `pnpm --filter @eyadex/invoice-pdf build`, `pnpm --filter @eyadex/api test`, then
      `feat(invoice-pdf): bound a worker render and name a size overflow`.

## Task 2 — render-input readers under RLS

- [x] **Step 1: Wire the dependency.** `apps/worker/package.json` gains
      `"@eyadex/invoice-pdf": "workspace:*"` and `"files": ["dist"]` (without it `pnpm deploy` copies
      `apps/worker/src` into the image and the source-free bundle check fails); `pnpm install` updates
      `pnpm-lock.yaml`. Confirm the deployed bundle has no `src`.
- [x] **Step 2: Write the failing database spec.** `__tests__/pdf-render-inputs.db.spec.ts` with
      `__tests__/pdf-render-fixtures.ts` (its own module: one clinic with a branch, a patient, an invoice with
      two lines seeded in **reverse** position order, a line discount, an invoice discount and a void invoice;
      a second clinic with the same shape; synthetic phone placeholders; real Arabic display names, so every
      case proves the Arabic round trip). `invoice_lines.kind` admits only `service` and `free`, so there is
      no separate tax line — the invoice-level `tax_rate_bp` / `tax_minor` carry the tax. Cases:
  1. a live invoice at the leased version and revisions answers `ready`, and
     `invoiceSchema.parse(snapshot.invoice)` succeeds — number, status, issued date, currency and exponent,
     the four money strings, `invoiceDiscount`, `voidReason`, `voidedAt`, `version`, branch names, both
     lines in position order with their discounts, the clinic header (`clinicAr`, `clinicEn`, `timezone`,
     `address`, `phone`, `commercialRegNo`), the patient display name and `logoKey`;
  2. an archived line is absent, and the order is by `position` (proved by the reverse-position seed);
  3. a version that moved answers `stale`;
  4. a moved clinic, branch **or** patient display revision answers `stale` while the invoice version is
     unchanged (three cases);
  5. an invoice of the other clinic answers `stale` (RLS negative: the row exists for the other clinic);
  6. a void invoice answers `ready` with `voidReason` and `voidedAt` set;
  7. the reader takes no row lock: a second connection holds an uncommitted `FOR UPDATE` on the invoice
     row while `read()` still completes, and `db.withTenant` was called exactly once;
  8. the reader reads no patient data beyond the display name — the snapshot carries no civil ID, phone,
     file number or settlement.
- [x] **Step 3: Run and confirm the missing module failure.**
      `pnpm --filter @eyadex/worker test:db -- src/invoice-pdfs/__tests__/pdf-render-inputs.db.spec.ts`.
- [x] **Step 4: Implement.** `ports/pdf-render-inputs.ts`:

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
    read(
      clinicId: string,
      invoiceId: string,
      invoiceVersion: number,
      renderRevision: string,
    ): Promise<PdfRenderInputsAnswer>;
  }
  ```

  `domain/pdf-render-revision.ts`: `pdfRenderRevisions(renderRevision)` extracts the three numbers with
  the same expression the database CHECK uses
  (`^[A-Za-z0-9_.-]+:([1-9][0-9]*):([1-9][0-9]*):([1-9][0-9]*)$`) and throws `TypeError` on anything else;
  `pdfRenderRevisionMatches(renderRevision, revisions)` compares. The renderer prefix is deployment
  configuration and is **not** compared here.

  `persistence/pg-pdf-render-inputs.ts` — one `db.withTenant(clinicId, …)` and one statement:

  ```sql
  SELECT i.id, i.number, i.status, i.source, i.source_id, i.branch_id,
    b.name_ar AS branch_name_ar, b.name_en AS branch_name_en, i.patient_id,
    to_char(i.issued_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS issued_at,
    i.currency, i.currency_exponent, i.subtotal_minor::text, i.discount_minor::text, i.tax_rate_bp,
    i.tax_minor::text, i.total_minor::text, i.invoice_discount, i.void_reason,
    to_char(i.voided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS voided_at, i.version,
    c.name_ar AS clinic_ar, c.name_en AS clinic_en, c.timezone, c.commercial_reg_no,
    c.logo_blob_key, b.address, b.phone, p.full_name,
    COALESCE((SELECT jsonb_agg(l ORDER BY l.position) FROM (
      SELECT position, kind, service_id, provider_id, description_ar, description_en, quantity,
        unit_price_minor::text AS unit_price_minor, line_discount, line_total_minor::text AS line_total_minor
      FROM invoice_lines
      WHERE clinic_id = i.clinic_id AND invoice_id = i.id AND archived_at IS NULL
    ) l), '[]'::jsonb) AS lines
  FROM invoices i
  JOIN branches b ON b.clinic_id = i.clinic_id AND b.id = i.branch_id
  JOIN clinics c ON c.id = i.clinic_id
  JOIN patients p ON p.clinic_id = i.clinic_id AND p.id = i.patient_id
  WHERE i.clinic_id = ${clinicId} AND i.id = ${invoiceId} AND i.version = ${invoiceVersion}
    AND c.pdf_display_revision::text = ${clinicRevision}
    AND b.pdf_display_revision::text = ${branchRevision}
    AND p.pdf_display_revision::text = ${patientRevision}
  ```

  Zero rows ⇒ `stale` (a moved version, a moved display revision, an unknown invoice, or another
  clinic's invoice). The `Invoice` object omits `settlement` (optional in the contract); the money stays
  the stored strings and the reader performs no arithmetic. `stale` is a **pre-render guard only**: it is
  not a currentness guarantee at publication, which stays a P5 gate.

- [x] **Step 5: Re-run and commit.** `feat(worker): read invoice render inputs under RLS`.

## Task 3 — the worker renderer port, adapter and failure translation

- [x] **Step 1: Write the failing specs.**
  - `domain/pdf-artifact.spec.ts`: `pdf_render_failed` and `pdf_renderer_unavailable` map to
    `store_unavailable` with their own log codes, and every other cause keeps its mapping.
  - `domain/pdf-render-revision.spec.ts`: the parser accepts a canonical triple, refuses a malformed
    value, and the matcher answers false on any difference.
  - `rendering/pdf-render-failure.spec.ts`: `pdf_busy` → `pdf_busy`; `pdf_size_limit` → `pdf_size_limit`;
    a plain `pdf_render_failed` → `pdf_render_failed`; `PdfCleanupError` → `pdf_renderer_unavailable`; an
    `Error("pdf_model_invalid")` → `pdf_invalid_model`; a `ConfigurationError` and an unknown error are
    rethrown unchanged; every translated error keeps the original as `cause` and carries no document text.
  - `rendering/typst-pdf-model-renderer.spec.ts`: the adapter forwards `executionMs` to the runtime
    renderer, refuses `0` and `60_001` at construction, passes **no** logo callback, returns the bytes
    unchanged, and translates a rejection into the mapped cause.
- [x] **Step 2: Run and confirm the missing module failure.** `pnpm --filter @eyadex/worker test`.
- [x] **Step 3: Implement.**
  - `ports/pdf-model-renderer.ts`:

    ```ts
    export interface PdfModelRenderer {
      render(model: InvoicePdfModel): Promise<Uint8Array>;
    }
    ```

  - `domain/pdf-artifact.ts`: add `pdf_render_failed` and `pdf_renderer_unavailable` to the causes and to
    the log codes, both mapped to `{ code: "store_unavailable", logCode: <their own> }`.
  - `rendering/pdf-render-failure.ts`: `pdfRenderFailure(error: unknown): never` — a `PdfCleanupError`
    maps to `pdf_renderer_unavailable`, any other `PdfProcessError` maps by its code, an `Error` whose
    message is `pdf_model_invalid` maps to `pdf_invalid_model`, and anything else is rethrown as it came.
  - `rendering/typst-pdf-model-renderer.ts`: `constructor(paths: TypstPdfRuntimePaths, executionMs: number)`
    builds `new TypstInvoicePdfRenderer(paths, { executionMs })`; `render` calls it with no logo
    preparation and wraps every rejection in `pdfRenderFailure`. The adapter reads no environment
    variable; the paths and the bound are constructor arguments.
- [x] **Step 4: Re-run and commit.** `feat(worker): render an invoice model behind a worker port`.

## Task 4 — the worker image and its checks

- [x] **Step 1: Write the failing image check.** `docker/tests/pdf-worker-toolchain.mjs`, mirroring
      `docker/tests/pdf-toolchain.mjs`: non-root, no `/app/src`, no `build-native.sh`/`qpdf-memory.cc` in the
      image, `Max core file size 0 0 bytes`, the four licence files, the two Amiri hashes, pinned
      `typst 0.15.1` and `qpdf 12.3.2`, one synthetic render through `/app/assets/invoice-pdf/render.mjs`,
      `%PDF-`, at most 5 MiB, one ordered page and embedded fonts — with the model imported from the deployed
      workspace package by **absolute path**
      (`/app/node_modules/@eyadex/invoice-pdf/dist/index.js`), because a bare specifier inside the mounted
      `/check` directory never resolves `/app/node_modules`. Add one case that proves the child's deadline is
      total and not per stage: point `config.typst` at a wrapper that sleeps past the remaining budget and
      exits 0, and require the render to fail inside the bound.
      _As built (review outcome 2):_ the wrapper replaces **both** `config.typst` and `config.qpdf`, runs the
      real binary and only then sleeps, and leaves a marker in `/dev/shm` when it outlives its sleep. Two
      renders — one that must fail inside a 3000 ms bound and leave no second-stage marker, one that must
      succeed inside a 15 000 ms bound and leave it — replace the wall clock as the discriminator. The check
      also carries the three child refusals, a direct `qpdf-memory` oversize case, and the construction of
      the deployed adapter.
- [x] **Step 2: Build and confirm the check fails on the current image.**
      `docker build -f apps/worker/Dockerfile -t eyadex-worker:ci .` then run the check.
- [x] **Step 3: Implement.**
  - `apps/worker/Dockerfile`: a `pdf-tools` stage identical in recipe to the API's, and **all three**
    stages (`pdf-tools`, `build`, `runtime`) pinned to
    `node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f` — the API pins
    all three for the same reason ("Native ABI matches the runtime base"). The runtime stage adds
    `libstdc++ libcrypto3 zlib libjpeg-turbo tini`, `/pdf-root` (mode 555), the four binaries,
    `libqpdf.so*`, the licences, `apps/api/assets/invoice-pdf/*.mjs` and `apps/api/assets/fonts` under
    `/app/assets`, the `sha256sum -c SHA256SUMS` step, and
    `ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/pdf-limit-launcher"]` with
    `CMD ["/usr/local/bin/node", "--conditions=eyadex-runtime", "dist/main.js"]` (an absolute node path:
    the launcher `execv`s its first argument and does not search `PATH`).
  - `.github/workflows/ci.yml`: as planned the `worker-image` job would have gained the arm64 rejection
    (`--target pdf-tools --build-arg TARGETARCH=arm64` must print
    `invoice_pdf_unsupported_architecture`) and the two in-image runs (`pdf-fonts.test.mjs` and
    `pdf-worker-toolchain.mjs`, both `--network none --read-only`, the second with
    `--cap-drop ALL --security-opt no-new-privileges` and `--conditions=eyadex-runtime`). Implemented
    instead as one host-side script both image jobs call (`docker/tests/pdf-image-checks.sh`), because the
    planned inline shell put `ci.yml` over the 300-line cap; the font helper moved to `verify`, where it
    needs no image. The review outcomes below record the anchored sentinel match and the added refusal
    cases.
- [x] **Step 4: Re-run and commit.** `feat(worker): package the PDF toolchain in the worker image`.

## Task 5 — records, full verification and the draft PR

- [ ] **Step 1: Records.**
  - `docs/adr/0039-worker-pdf-renderer-and-toolchain.md`: context, decision and consequences for (a) the
    worker image consuming the API-owned asset files from the same repository paths, with the recipe in
    `build-native.sh` and the launcher entrypoint mandatory because `assertPdfDumpPolicy` fails closed
    without it; (b) the worker owning its render-input reads, including the direct `patients` read of
    `full_name` only, why the API's reader and `InvoicePdfDocument` are not reused (no cross-app import),
    and the duplication risk — the SQL mapping is duplicated, the model shape is not, because
    `invoicePdfModel` stays the single source; (c) the 30 s render bound inside the 60 s job deadline and
    the 60 s runtime ceiling with the 5 s API default.
  - `docs/adr/0037-bilingual-server-pdf.md`: an amendment pointing at ADR-0039 for the worker image and the
    worker reads, and at ADR-0038 for the 60 s job bound; the API's own 5 s default and its asset
    ownership are unchanged.
  - `CLAUDE.architecture.md`: amend §2's sentence (the API retains tenant reads and the Typst adapter)
    rather than appending — the worker now owns its render-input reads and its renderer adapter, and the
    new `rendering/` folder is part of the module shape.
  - `docs/specs/finance-f1-pdf-design.md` §4: the worker bound, the **mechanism** (a per-clinic poller over
    `invoice_pdf_jobs` admitted by `RequestInvoicePdf`, not an outbox event) and the ledger's storage key
    (`clinic/<clinicId>/invoice-pdfs/<jobId>/<uploadId>`), which supersedes the
    `invoices/<clinic>/<invoice>/v<version>.pdf` sketch.
- [ ] **Step 2: Full verification.** `pnpm --filter @eyadex/worker typecheck | lint | test | test:db | build`,
      `pnpm --filter @eyadex/invoice-pdf typecheck | lint | test | build`,
      `pnpm --filter @eyadex/api typecheck | lint | test`, Prettier on the changed files, `git diff --check`,
      a diff scope check (no `db/sql`, no `main.ts`, no lockfile entry beyond the workspace dependency) — and
      the two Linux paths CI owns: build the API image and run its `pdf-fonts.test.mjs` and
      `pdf-toolchain.mjs` in-image, and run the `pdf-reproduction` container steps, because Task 1 changes the
      very files those jobs execute.
- [ ] **Step 3: Guards.** Run `clean-code-guard` and `test-guard` over the changed code; fix every
      blocking finding and re-run the affected gates.
- [ ] **Step 4: Commit and deliver.** `docs(pdf): record the worker renderer slice`, then a draft PR
      against `T3-CODE/p4b1-invoice-pdf-publication`. No merge request, no HOLD lift, no staging migration.

## Open items for later slices

1. **The logo.** P4b-2 renders without it, and `INVOICE_PDFS_ENABLED` must not be enabled anywhere before
   it exists. P4b-3 needs a worker medical-blob source, the 1 MiB and magic-byte validation, the private
   per-render `--root` with single-owner disposal that
   `apps/api/src/modules/billing/rendering/pdf-logo-file.ts` implements, and a widening of
   `PdfModelRenderer.render` with `prepareLogo?: PreparePdfLogo`.
2. **A poisoned renderer instance.** `pdf_renderer_unavailable` tells P4b-3 to recreate the instance, but
   the job still records a retryable `store_unavailable`: the ledger has no pause state and no migration
   is allowed.
3. **A render cannot be aborted.** `MemoryPdfProcess.runPrepared` takes no `AbortSignal`, so a lost lease
   during a render only shows up at publication, where the post-lock recheck refuses it. `SHUTDOWN_TIMEOUT_MS`
   in `worker.ts` is 30 000 ms — equal to the render bound — so P4b-3 must reconcile graceful shutdown with
   an uncancellable render.
4. **In-flight renders per instance.** One renderer admits two pipelines and queues two for at most 2 s;
   P4b-3 must cap its in-flight renders to two per instance or every extra job becomes a spurious `pdf_busy`.
5. **A `stale` answer on a running job has no write.** `PdfJobStore` has no `running → superseded` method and
   `PDF_FAILURE_CODES` excludes `superseded`, although `invoice_pdf_job_guard` allows the transition;
   P4b-3 needs a fenced write before it can retire such a job.
6. **The upload is not bounded by the render bound.** `S3PdfBlobStore.put` uses a 300 s timeout unless the
   caller passes its own `AbortSignal`; P4b-3 must pass one bounded by `deadline_at`.
7. **New log codes and raw database errors.** `pdf_render_failed` and `pdf_renderer_unavailable` join P4b-1
   open item 9 (the worker log-event allowlist), and `PgPdfRenderInputs` surfaces raw driver errors that
   P4b-3 must wrap in `PdfCauseError("pdf_db_unavailable")` (open item 14).
8. **The 30 s render bound is a slice decision, not an ADR number.** ADR-0038 fixes the 60 s job bound; the
   30 s render bound and the 60 s runtime ceiling are recorded here and in ADR-0039.
9. **The API's effective bound is pinned by Task 1's spec**, through the argv expectation in
   `typst-invoice-pdf.spec.ts`; no API-level test asserts the adapter's own constructor limit.
10. **The model builder rejects more than 50 lines and blank patient names.** Those are `invalid_model`
    (terminal) for the worker; the admission path in the API is what should refuse them earlier.
11. **The API adapter collapses `pdf_size_limit` to `pdf_render_failed`.**
    `apps/api/src/modules/billing/rendering/invoice-pdf-document.ts` maps every non-`pdf_busy`
    `PdfProcessError` to `pdf_render_failed`, and `ApiErrorCode` has no `pdf_size_limit`. Unreachable today
    (the API renderer is not wired), and this slice forbids an `apps/api` TypeScript source change; revisit
    when the API renderer is wired or when P5 defines the HTTP error for a worker-rendered job.
12. **The intermediate Typst PDF stays bounded by `outputBytes`.** One reviewer asked to bound only the
    final PDF, because `qpdf from-json` can shrink an intermediate. The other pointed at ADR-0037, which
    contracts _both_ PDFs at 5 MB, and at the fact that Typst output is deterministic for a fixed snapshot,
    so a retry cannot change the answer. The intermediate bound stays, and a document above it is terminal.
13. **A poisoned instance keeps admitting work for up to one second.** `execute` sets `unavailable` inside
    the `pdfProcessGroupGone` continuation, and that probe polls for up to 1 000 ms, so two new pipelines
    can be admitted while the group is still unconfirmed. Pre-existing and harmless (each new pipeline
    confirms its own group), but a future slice may set a synchronous flag in the `close` handler and have
    `acquire()` refuse while it is set.
14. **The sentinel exit code 21 is a convention, not a standard.** It is outside Node's 1–14 range and
    outside the memory bridge's generic exit 2, which is what makes it safe. A future tool added to the
    pipeline must not reuse 21 for anything else.
15. **The `AT TIME ZONE 'UTC'` guard on `issued_at` / `voided_at` has no regression test.** The reader is
    correct by construction — `AT TIME ZONE 'UTC'` on a `timestamptz` yields a naive timestamp, and
    `to_char` on a naive timestamp applies no timezone — but dropping the clause would only show up in a
    non-UTC session, which the suite cannot produce: the guarded `tx.execute` forbids `SET`, `set_config`
    is on the statement guard's ban list, and a connection-string `options=-c TimeZone=…` parameter is not
    honoured (verified with `psql`; not re-verified with the driver). Revisit if `packages/db` gains a
    supported way to open a session with a non-default timezone.
16. **The `kind='free'` line branch and a non-null `provider_id` are never exercised.** Every seeded line
    is `service` with `provider_id = NULL`. Both are trivial passthroughs, so a future slice may add them
    to the fixture rather than this one growing past the 300-line limit.
17. **The model builder's terminal failures other than `pdf_model_invalid` are not classified.**
    `invoicePdfModel` → `dateText` → `Intl.DateTimeFormat` throws `RangeError` for an invalid
    `clinics.timezone`, and `.format(new Date(bad))` throws `RangeError: Invalid time value`. Both reach
    `pdfRenderFailure`'s identity rethrow, so `pdfFailureFromError` maps them to a retryable
    `store_unavailable` with `pdf_failure_unmapped` instead of the terminal `invalid_model`. Not
    reachable today — nothing in the worker calls the builder, and the adapter receives an already-built
    model. P4b-3 must wrap any builder throw at its call site in `PdfCauseError("pdf_invalid_model")`, or
    a later slice must have `invoicePdfModel` convert its own `Intl`/`Date` failures.
18. **Construction-time refusals escape the adapter untranslated.** `pdfRenderFailure` wraps `render`
    only, so a relative path or an out-of-range bound throws a raw `PdfProcessError`. The plan requires
    the refusal to be the runtime's own, so this is intended — but P4b-3 must construct the adapter once
    at the composition root and fail fast at boot, never per job, or a permanent misconfiguration would
    burn three attempts as `pdf_failure_unmapped`.
19. **`apps/api/Dockerfile:8` still says "versions … are pinned".** The Task 4 review corrected the same
    comment in the worker image (apk packages carry no versions; only the two downloaded tarballs are
    checksum-pinned in `build-native.sh`). The API file belongs to P4b-1, so it is left for that slice's
    follow-up PR.
20. **This plan is over the 300-line cap in `CLAUDE.md` §4.** It was 304 lines at its first commit and
    grew with the review-outcome tables. The orchestrator did not restructure it inside this slice —
    the file is the slice's own record and was already over at HEAD. A follow-up must split it (the
    review-outcome sections are the obvious candidate for a sibling file), or the owner must say whether
    plan documents are exempt from §4.
21. **`pdfRenderRevisionMatches` has no production consumer.** `clean-code-guard` flagged it: the reader
    compares the revisions in SQL, so only the domain spec uses the matcher. It is kept because P4b-3 is
    expected to consume it; if P4b-3 does not, delete the function and its `describe` rather than carry it.

## Task 1 review outcomes

Two independent reviews of the implemented Task 1 ran (a read-only Antigravity Carbon run and an
independent MiniMax M4 verifier); both answered `changes required`. Every blocking finding is applied.

| #   | Finding                                                                                                                                                                   | Sev | Applied as                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The memory bridge still capped the final PDF at 5 MiB with a generic exit 2, so the final-stage overflow could never become `pdf_size_limit`                              | P1  | `qpdf-memory.cc` returns the sentinel exit for that one condition; `render.mjs` treats any step's sentinel exit as the sentinel.                                              |
| 2   | `release()` threw `PdfCleanupError` out of `finally`, and `execute` branched on the instance-wide `unavailable`, so a sibling's poisoning corrupted an in-flight pipeline | P1  | `release()` is accounting only; `execute` decides on its own group result; the dispose failure no longer overwrites an existing failure. A sibling regression spec was added. |
| 3   | Nothing executed the child's sentinel / exit 4 contract                                                                                                                   | P1  | `docker/tests/pdf-toolchain.mjs` proves the sentinel (byte bound and step sentinel) and exit 4 in the image; the API spec proves exit 4 on every platform.                    |
| 4   | `limits` was mutable after the constructor validated it                                                                                                                   | P2  | The four fields are `readonly` and the effective object is frozen; a spec proves the immutability.                                                                            |
| 5   | The spec's group mock replaced the kernel probe for the whole file, the Linux case was skipped, and the accept/refuse assertions were thin                                | P2  | The mock delegates to the real probe by default, the case runs on every platform, and the accept cases assert the effective values.                                           |
| 6   | The pass-through loop did not pin the remap's `code` half, and the missing-binary assertion accepted any `PdfProcessError`                                                | P2  | The loop gained `pdf_busy` with the sentinel exit, `pdf_render_failed` with no exit, exit 1, exit 3 and exit 4; both missing-binary cases assert the fixed code.              |
| 7   | The README claimed no exit code writes anything, and a rewrap left an orphaned line                                                                                       | P2  | The claim is scoped to the failures the script detects, the native sentinel is documented, and the orphaned line is joined.                                                   |

Round 2 ran the same two reviewers over the fixed change set; both answered
`approve with non-blocking findings`. Every remaining finding was applied.

| #   | Finding                                                                                                                                                | Sev | Applied as                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The sibling regression decided its ordering by a 200 ms wall-clock cushion, so a loaded runner could flip which pipeline consumed the mocked refusal   | P2  | The healthy pipeline's `prepare` awaits the poisoning pipeline, so the probe order is decided by control flow, not by timing.                    |
| 2   | `docker/tests` had no `.gitattributes`, so a Windows checkout could turn the stub's shebang into `#!/bin/sh\r\n` and break the in-image case           | P2  | `docker/tests/.gitattributes` pins `*.sh text eol=lf`.                                                                                           |
| 3   | Exit 3 was overloaded: Node reserves 1 to 14 for its own internal failures, so a runtime crash of `render.mjs` would have become a terminal size limit | P2  | The sentinel moved to **21** in `qpdf-memory.cc`, `render.mjs`, `typst-invoice-pdf.ts`, the specs and the in-image stub.                         |
| 4   | `Object.freeze({ ...defaults, ...limits })` let an explicitly `undefined` key override the default and fail construction                               | P2  | The constructor drops explicitly-undefined keys before merging.                                                                                  |
| 5   | The plan's `run()` snippet omitted the `outputLimit !== undefined` gate, and its File map and steps omitted the round-1 additions                      | P2  | The snippet, the File map and Steps 1 and 3 now match the code, including the cross-platform exit-4 case and the `prepareWithinDeadline` change. |
| 6   | The API spec's missing-binary case still accepted any `PdfProcessError`                                                                                | P2  | It asserts `{ code: "pdf_render_failed" }`.                                                                                                      |

## Task 2 review outcomes

Two independent reviews of the implemented Task 2 ran (a read-only Antigravity Carbon run and an
independent MiniMax M4 verifier). The verifier answered `changes required` with one P1; every finding
is applied.

| #   | Finding                                                                                                                                                                                   | Sev | Applied as                                                                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `read` was not `async`, so a malformed render revision threw synchronously out of the port instead of returning a rejected promise, which `packages/db` documents as the wrong convention | P1  | `read` is `async`, the port JSDoc declares `@throws`, and a spec proves the rejection.                                                                                                                        |
| 2   | The `COALESCE(..., '[]'::jsonb)` branch — an invoice whose every line is archived — was never exercised, so a dropped `COALESCE` would crash the render loop                              | P2  | A case archives every line of the void invoice and asserts `lines: []` with `invoiceSchema.parse` still accepting.                                                                                            |
| 3   | Nothing asserted the reader issues exactly **one** `tx.execute`; two calls inside one tenant transaction would each take their own READ COMMITTED snapshot                                | P2  | The no-lock case reads through a counting `Database` wrapper and asserts one statement.                                                                                                                       |
| 4   | No case proved Arabic survives the seed → read round trip; the implementer claimed `psql` argv cannot carry it on Windows                                                                 | P2  | The orchestrator disproved the claim empirically (13 characters, byte-identical, through `execFileSync` argv) and the fixture now seeds real Arabic display names.                                            |
| 5   | `stillHeld()` was asserted after a 10 s hold, so a loaded runner could see the holder already committed                                                                                   | P2  | The hold defaults to 30 s.                                                                                                                                                                                    |
| 6   | The `AT TIME ZONE 'UTC'` guard is correct by construction but unguarded against a future refactor                                                                                         | P2  | Recorded as open item 15: the guarded `tx.execute` forbids `SET`, and a connection-string `options` parameter is not honoured, so a non-UTC session cannot be produced through the public `Database` surface. |
| 7   | `pdfRenderRevisionMatches` has no consumer and no test in this commit                                                                                                                     | P2  | Kept in Task 3, which the plan already assigns its unit spec; the domain spec is now explicitly required there.                                                                                               |
| 8   | `patientPhone` was `+96500000000`, an unassignable but number-shaped placeholder                                                                                                          | P2  | It is `SYNTHETIC-PATIENT-PHONE`.                                                                                                                                                                              |
| 9   | The plan's fixture step asked for a tax line the schema cannot hold                                                                                                                       | P2  | The step now says so, so Task 5 does not re-litigate it.                                                                                                                                                      |
| 10  | The `NULL` header branches and the `kind='free'` line branch were never exercised                                                                                                         | P2  | A case nulls the branch contact, the commercial registration number and the logo key and asserts they stay null; the `free` line stays an open item (16).                                                     |

The Antigravity Carbon run answered `approve with non-blocking findings`; its findings are applied too.

| #   | Finding                                                                                                      | Sev | Applied as                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------ | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 11  | The parser accepted a `render_revision` longer than the `varchar(256)` column the API enforces               | P2  | Both `pdfRenderRevisions` and `pdfRenderRevisionMatches` refuse a value longer than 256; Task 3's domain spec covers the 256/257 boundary.                                                             |
| 12  | The no-lock holder locked only `invoices`, so a scoped `FOR SHARE OF c, b, p` or a line lock would not block | P2  | The holder now takes `FOR UPDATE` on `invoices`, `clinics`, `branches`, `patients` and `invoice_lines`.                                                                                                |
| 13  | No case proved the snapshot is render-ready                                                                  | P2  | Case 1 passes the snapshot through `invoicePdfModel`.                                                                                                                                                  |
| 14  | Raw UTF-8 in `psql` argv is unsafe on this host                                                              | P2  | Not applied: the orchestrator measured it — 13 characters, `length()` 13 in PostgreSQL, byte-identical through `execFileSync` argv — and the seeded Arabic now round-trips through the real read path. |

## Task 3 review outcomes

Two independent reviews of the implemented Task 3 ran; both answered
`approve with non-blocking findings`, with no P0 and no P1. Every finding is applied.

| #   | Finding                                                                                                                       | Sev | Applied as                                                                                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------ |
| 1   | The construction-refusal assertion accepted any `PdfProcessError`, so it could not tell a refused bound from a refused path   | P2  | It now asserts the thrown error is a `PdfProcessError` with `code === "pdf_render_failed"`.                  |
| 2   | `MALFORMED` exercised a leading zero only in the clinic position, so a numeric-coercion defect in positions 2 or 3 would pass | P2  | `typst:1:01:1` and `typst:1:1:01` were added.                                                                |
| 3   | The matcher had no positive case at exactly 256 characters                                                                    | P2  | One case answers `true` at 256 and `false` at 257.                                                           |
| 4   | `pdfRenderRevisionMatches` duplicated the parser's length bound and expression, so the two could drift                        | P2  | It now goes through `pdfRenderRevisions` inside a `try`/`catch`, so the bound and the expression exist once. |
| 5   | The port did not say that a `pdf_renderer_unavailable` answer means the owner must rebuild the instance                       | P2  | The interface JSDoc says so.                                                                                 |
| 6   | `toEqual` could not distinguish `{ executionMs }` from `{ executionMs, queueMs: undefined }`                                  | P2  | Both assertions use `toStrictEqual`.                                                                         |
| 7   | The `MAPPINGS` comment claimed the log code is where the difference survives, while nothing emits it yet                      | P2  | The comment now says "once P4b-3 emits them".                                                                |
| 8   | The model builder's other terminal failures are unclassified, and construction refusals escape the adapter untranslated       | P2  | Recorded as open items 17 and 18.                                                                            |

The Antigravity Carbon run answered `approve with non-blocking findings`; its findings are applied too.

| #   | Finding                                                                                                                                                                       | Sev | Applied as                                                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 9   | The adapter spec's subclass recorded `limits` but not `paths`, so a rewritten path would pass; there was no relative-path case and no identity case for an unknown error      | P2  | The subclass records `paths`, a case asserts them, a relative path is refused with the fixed code, and an unknown error reaches the caller by identity.             |
| 10  | The no-leak case's original carried a path and stderr but no document bytes or patient text, and it did not inspect `stack`                                                   | P2  | The case now uses a polluted `PdfProcessError` whose message carries a path, `%PDF-` bytes and patient text, and asserts none of them reaches `message` or `stack`. |
| 11  | `MALFORMED` never exercised the branch or patient positions, a missing prefix or a forbidden prefix character, and no case proved a revision beyond `Number.MAX_SAFE_INTEGER` | P2  | The list gained `typst:1:0:1`, `typst:1:1:0`, `typst:1:1:1a`, `:1:1:1`, `typst/1:1:1:1` and `typst 1:1:1:1`, and a case pins `9007199254740993`.                    |
| 12  | `PDF_FAILURE_LOG_CODES` had no test, and the `it.each` table was not pinned to `PDF_FAILURE_CAUSES`, so a new cause could skip its mapping                                    | P2  | The table moved into a constant and two cases pin it to the cause list and the log-code list.                                                                       |

## Task 4 review outcomes

Three review rounds ran over the implemented Task 4 (a read-only Antigravity Carbon run and an independent
MiniMax M4 verifier run in each). Round 1 answered `request changes` with two P1s; rounds 2 and 3 found no
P0 and no P1. Every finding is applied except the two marked "not applied".

| #   | Finding                                                                                                                                                                                                | Sev | Applied as                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The arm64 rejection could pass for the wrong reason: BuildKit echoes the guard's `RUN` command and the Dockerfile context lines, so an unanchored search finds the sentinel even when the guard passed | P1  | `grep -Eq '(^\|[[:space:]])invoice_pdf_unsupported_architecture$'` in `pdf-image-checks.sh`. Measured on real logs: arm64 7 loose / 2 anchored matches, amd64 2 loose / 0 anchored.                                                                                                                                                                                                                       |
| 2   | The deadline case passed vacuously against a per-stage timeout and against a hardcoded 5 s bound that ignores `config.executionMs`                                                                     | P1  | The stand-in wraps **both** the typst and the qpdf-memory steps, runs the real binary and only then sleeps, and leaves a `/dev/shm` marker when it outlives its sleep. Two renders (3000 ms must fail with no second-stage marker, 15 000 ms must succeed and leave it) replace the wall clock. Two mutant images — `timeout: executionMs`, and `deadline = now + 5000` — both fail the marker assertion. |
| 3   | `pdf-fonts.test.mjs` is a pure in-memory helper, so its run inside the image jobs proved nothing about the image                                                                                       | P2  | Removed from the script; `verify` runs `node --test docker/tests/pdf-fonts.test.mjs`. The in-image checks still assert embedded fonts on a real rendered PDF.                                                                                                                                                                                                                                             |
| 4   | The worker check omitted the sentinel and invalid-contract refusals the API check has                                                                                                                  | P2  | Three `refused(...)` cases: `outputBytes: 1024` → 21, the oversize bridge → 21, `executionMs: 0` → 4, each with empty stdout and stderr.                                                                                                                                                                                                                                                                  |
| 5   | The "versions … are pinned" comment overstated the pinning (apk packages carry no versions)                                                                                                            | P2  | Reworded in `apps/worker/Dockerfile`; the API's identical comment is open item 19.                                                                                                                                                                                                                                                                                                                        |
| 6   | The file-map deviation was not recorded                                                                                                                                                                | P2  | Recorded in the File map and in Task 4 Step 3, with the 316-line measurement that forced it.                                                                                                                                                                                                                                                                                                              |
| 7   | The "no stdout / no stderr" assertions cannot fail today                                                                                                                                               | P2  | Not applied: kept on purpose as regression guards for a future change that leaks bytes or diagnostics on a failure path.                                                                                                                                                                                                                                                                                  |
| 8   | Nothing in CI imported the deployed worker adapter, so a broken `dist/` or export map would stay green                                                                                                 | P2  | The check constructs `TypstPdfModelRenderer` from `/app/dist/invoice-pdfs/rendering/typst-pdf-model-renderer.js` with the absolute asset paths and the 30 s bound, and two `assert.throws` cases pin the relative-path and `60_001` refusals.                                                                                                                                                             |
| 9   | The two asset `COPY` lines were root-owned, so a restrictive build-host umask could leave `eyadex` unable to read them                                                                                 | P2  | Both use `--chown=eyadex:eyadex`, matching the API image, whose assets arrive eyadex-owned through the deploy bundle.                                                                                                                                                                                                                                                                                     |
| 10  | `.gitattributes` had no `*.mjs` rule, so a Windows checkout with `core.autocrlf=true` would break the shebang the check executes itself with                                                           | P2  | `*.mjs text eol=lf`; every existing `docker/tests` blob was already LF, so nothing renormalizes.                                                                                                                                                                                                                                                                                                          |
| 11  | `process.argv[2] in STAGE_SLEEP_MS` also matched inherited `Object.prototype` keys, and `Atomics.wait` with a function timeout blocks forever                                                          | P2  | `Object.hasOwn`.                                                                                                                                                                                                                                                                                                                                                                                          |
| 12  | The comment claimed the `refused(...)` cases verify the compiled bridge's oversize sentinel, while all three stop before `qpdf-memory` runs                                                            | P2  | The comment is reworded, and a direct case attaches an incompressible base64 stream to the catalog and requires `from-json` to answer 21 with no bytes.                                                                                                                                                                                                                                                   |
| 13  | The marker discriminator still needed the first stage to finish inside the bound, so a very slow machine could let a per-stage mutant pass silently                                                    | P2  | A second marker records the first stage, and run A requires it present, so that case fails loudly instead.                                                                                                                                                                                                                                                                                                |
| 14  | An environment problem (`--ipc=none`, so no `/dev/shm`) was reported as a render failure                                                                                                               | P2  | An up-front `assert(existsSync("/dev/shm"))` next to the stand-in probe.                                                                                                                                                                                                                                                                                                                                  |
| 15  | The marker assertion's message blamed a per-stage timeout for a hardcoded-bound failure                                                                                                                | P2  | The message now says the bound is not shared across the stages.                                                                                                                                                                                                                                                                                                                                           |
| 16  | Task 4 Step 1 still described the superseded design                                                                                                                                                    | P2  | Reworded in place with an "As built" note.                                                                                                                                                                                                                                                                                                                                                                |

The check now runs in about 11 s in the worker image. `ci.yml` is 296 lines and
`pdf-worker-toolchain.mjs` 290.

## Task 5 guard outcomes

`clean-code-guard` and `test-guard` ran over the whole slice diff (`0a21b7d1..HEAD`, 33 files). **Both
returned 0 blocking findings**; 7 + 8 non-blocking findings are recorded here with their decision. The
guards also re-ran the changed unit specs (invoice-pdf 35 pass, worker `invoice-pdfs` 122 pass, API PDF
specs 37 pass), rebuilt both images, and re-ran both in-image checks.

| #   | Guard | Finding                                                                                                           | Decision                                                                                                                                       |
| --- | ----- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | clean | `pdfRenderRevisionMatches` has no production consumer; the reader compares in SQL                                 | Kept for the P4b-3 consumer the plan assumes. Open item 21 makes deletion the fallback.                                                        |
| 2   | clean | `render.mjs` exits 4 for an invalid contract, and 4 is Node's own internal runtime failure code                   | Follow-up. Diagnostics only: the parent maps any non-21 code to `pdf_render_failed`, and the parent validates the same bounds before spawning. |
| 3   | clean | The `run` closure in `render.mjs` takes five parameters                                                           | Follow-up (object parameter).                                                                                                                  |
| 4   | clean | `toSnapshot` in `pg-pdf-render-inputs.ts` is about 48 lines                                                       | Follow-up (split into invoice / header / lines).                                                                                               |
| 5   | clean | The `release()` comment ended in a non-sequitur ("so release never throws")                                       | **Applied now** — the clause is removed.                                                                                                       |
| 6   | clean | The two in-image checks each define a local `refused(config, expected)` with the same contract                    | Follow-up (extract `docker/tests/pdf-refusals.mjs`).                                                                                           |
| 7   | clean | `pdf-process.ts` strips explicitly-`undefined` keys before merging, and no caller passes one                      | Follow-up; harmless while no caller reads a config object.                                                                                     |
| 8   | test  | The adapter spec mocks a workspace package and asserts what the mock received                                     | Kept. Mitigated by `pdf-worker-toolchain.mjs`, which constructs the real adapter from `/app/dist` and renders a real PDF.                      |
| 9   | test  | Three adapter tests re-verify the translator; one pass-through assertion; a cast instead of a real model          | Follow-up (keep one translator case, use `invoicePdfModel`).                                                                                   |
| 10  | test  | Five value-only failure cases are separate tests; a call-count assertion; a constant pin; a pin the types enforce | Kept: the names read as requirements and the bound contract is published.                                                                      |

## Plan review outcomes

Two independent reviews of this plan ran (a read-only Antigravity Carbon run and an independent MiniMax M4
verifier); both answered `changes required`. Every finding was applied to the plan above.

| #   | Finding                                                                                                                                                              | Sev | Applied as                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `pdf_size_limit` is unreachable in production: `render.mjs` caps its own PDF steps at `maxBuffer = 5 MiB`, so an oversize document dies inside the child with exit 1 | P1  | `render.mjs` takes `outputBytes`, raises the hard cap, checks the produced bytes and exits with the sentinel code 21; the renderer maps it to `pdf_size_limit`. |
| 2   | The reader checked only `invoices.version`, ignoring the three guarded display revisions in `render_revision`                                                        | P1  | `read()` takes `renderRevision`; the statement filters on the three revisions; three new spec cases.                                                            |
| 3   | Two statements in one `READ COMMITTED` transaction can tear totals against lines                                                                                     | P1  | One statement with a `jsonb_agg` subquery for the ordered active lines.                                                                                         |
| 4   | The API spec `typst-invoice-pdf.spec.ts` asserts the exact argv JSON and breaks when `executionMs` is added                                                          | P1  | The file is now an allowed API-side edit; the expectation gains `executionMs: 5000` and `outputBytes: 5_242_880`, which pins the API adapter's bound.           |
| 5   | `PdfCleanupError` was mapped to a job failure while open item 3 said a poisoned instance must not be one                                                             | P1  | `PdfCleanupError` (now also raised for an already-unavailable instance) maps to the distinct `pdf_renderer_unavailable` cause; open item 2 states the trade.    |
| 6   | The worker's `build` and `runtime` stages stayed on a floating tag while `pdf-tools` was pinned                                                                      | P1  | All three stages pin the same digest.                                                                                                                           |
| 7   | Task 5's verification never ran the two Linux jobs that execute the changed files                                                                                    | P1  | Step 2 now builds the API image, runs its two in-image checks and runs the `pdf-reproduction` container steps.                                                  |
| 8   | The ownership move (worker reads, direct `patients` read, a second invoice mapper) needed an ADR, not a one-line architecture note                                   | P1  | ADR-0039 records it; `CLAUDE.architecture.md` §2 is amended in place.                                                                                           |
| 9   | The "no locks" assertion read `pg_locks` after the transaction had already committed                                                                                 | P1  | Replaced by a second connection holding an uncommitted `FOR UPDATE` while `read()` completes, plus `withTenant` called exactly once.                            |
| 10  | The adapter spec never proved `executionMs` reaches the runtime renderer                                                                                             | P1  | The spec asserts the forwarding, the `0`/`60_001` construction refusals and the absent logo callback.                                                           |
| 11  | The package spec's 5 s case exceeds Vitest's own 5 s timeout, and its boundary cases were thin                                                                       | P1  | The case carries `{ timeout: 15_000 }`; the spec asserts `limits`, all four ceiling boundaries, and the exact `outputBytes` edge.                               |
| 12  | No task edited `apps/worker/package.json` or the lockfile, and Task 1 did not rebuild the package's `dist`                                                           | P1  | Task 2 opens with the dependency, `"files": ["dist"]` and the lockfile; Task 1 Step 4 builds the package.                                                       |
| 13  | The image check's bare package import cannot resolve from the mounted `/check` directory, and the bundle would ship `src`                                            | P1  | The import is the absolute deployed path; `"files": ["dist"]` keeps the bundle source-free.                                                                     |
| 14  | `render.mjs` silently fell back to 5 s for a present-but-invalid `executionMs`                                                                                       | P2  | A present-but-invalid value is a fatal configuration error (exit 4).                                                                                            |
| 15  | Three P4b-3 obligations were missing from the open items (a `stale` job has no write, shutdown versus an uncancellable render, log codes and raw database errors)    | P2  | Open items 3, 5, 6 and 7.                                                                                                                                       |
| 16  | The 30 s bound does not bound the upload, and the plan cited a stale line count                                                                                      | P2  | Open item 6; the fixture line count is 262.                                                                                                                     |

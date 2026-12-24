# ADR-0039: Worker invoice-PDF renderer and its toolchain

Status: accepted for local implementation and review only; release remains HOLD. No migration, no
activation, no deployment, no staging change.
Date: 2026-12-08
Related: ADR-0037 (renderer, native and template assets), ADR-0038 (job ledger, 60 s worker bound),
ADR-0015 (worker image), ADR-0021 (staging and HOLD), ADR-0024 (SQL baseline).

## Context

ADR-0037 keeps the Typst/qpdf pipeline in the API under a five-second bound and keeps the native and
template assets API-owned. ADR-0038 approved a worker candidate with a sixty-second execution bound and
the three tenant ledgers of `0077`-`0078`, which remain unapplied. P4b-1 added the upload and publication
ledger without wiring anything.

P4b-2 makes the worker _able_ to render: it must package the same toolchain, read its own render inputs
under RLS, and translate failures into the ledger's existing codes. It does so without a migration, without
a cross-app import, without touching the API's synchronous path, and without wiring a renderer into the
worker's composition root — that is P4b-3.

## Decision

### The worker image packages the API's toolchain from the same repository files

- `apps/worker/Dockerfile` gains a `pdf-tools` stage that runs the API's own recipe,
  `apps/api/assets/invoice-pdf/build-native.sh`: the pinned Typst 0.15.1 tarball, qpdf 12.3.2 built from
  source with `qpdf-memory.cc` and `pdf-limit-launcher.cc`. All three stages (`pdf-tools`, `build`,
  `runtime`) are pinned to one `node:24-alpine@sha256:44fce696…` digest, because the native ABI must match
  the runtime base.
- The runtime stage copies `apps/api/assets/invoice-pdf/*.mjs` and `apps/api/assets/fonts` from the same
  repository paths, owned by `eyadex:eyadex`. The API image receives them through its deploy bundle;
  `apps/worker`'s `files` is `["dist"]`, so the worker must copy them explicitly. Nothing is duplicated in
  the repository and no asset moves.
- `ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/pdf-limit-launcher"]` is mandatory: the launcher zeroes
  the core limit the renderer children inherit, and `assertPdfDumpPolicy()` fails closed without it. The
  launcher `execv`s its first argument without searching `PATH`, so `CMD` uses an absolute node path.
- The runtime stage also carries `libstdc++ libcrypto3 zlib libjpeg-turbo tini`, `/pdf-root` (mode 555),
  the four binaries, `libqpdf.so*`, the licence and notice files, and a `sha256sum -c SHA256SUMS` gate on
  the fonts. A non-amd64 toolchain is refused by name (`invoice_pdf_unsupported_architecture`).

### The worker owns its render-input reads

- `PgPdfRenderInputs` runs **one statement** inside one `withTenant` transaction as `eyadex_app`: the
  invoice, the clinic/branch header, the patient display name and the ordered active lines, the last in a
  `jsonb_agg` subquery. Totals and lines can therefore never come from two committed versions.
- It reads `patients.full_name` directly and nothing else from `patients`, and it filters on
  `invoices.version = invoice_version` **and** on the three guarded display revisions carried by the job's
  `render_revision`. Anything else answers `stale`, which is a guard before rendering only; currentness at
  publication belongs to P5.
- The API's reader and `InvoicePdfDocument` are not reused, because a cross-app import is forbidden and
  the API reader's shape is tied to its own composition. The duplication risk is bounded: the SQL mapping
  is duplicated, the print model is not, because `invoicePdfModel` in `@eyadex/invoice-pdf` stays the single
  source of the model shape.

### The worker render bound is 30 s inside the 60 s job deadline

- `MemoryPdfProcess` keeps **5 s as its default** and raises its **ceiling to 60 s**. The API adapter passes
  no limits, so the synchronous API path is unchanged.
- The worker bound is **30 s**, passed as the adapter's constructor argument; nothing in P4b-2 constructs
  the adapter, because the composition root is P4b-3. The job's execution deadline is 60 s from the claim
  and `heartbeatPdfJob` caps `lease_until` at `deadline_at`, so a render that used the whole 60 s could
  never publish; 30 s + 2 s queue + 1 s cleanup leaves 27 s for sealing, upload and publication.
- The paths and the bound are constructor arguments, never environment variables. P4b-3 owns them at the
  composition root and must construct the adapter once and fail fast at boot: a construction refusal
  escapes `pdfRenderFailure` untranslated, so a per-job construction would burn three attempts.

### Failure translation without a migration

- Two new causes, `pdf_render_failed` and `pdf_renderer_unavailable` (the latter for `PdfCleanupError`,
  including an instance that is already unavailable), map to the retryable `store_unavailable` with their
  own log codes. `0077`'s `error_code` list is unchanged, so no migration is needed.
- `pdf_model_invalid` maps to the terminal `invalid_model`. `pdf_size_limit` is the third
  `PdfProcessError` code and is reached through the child's sentinel exit **21** — Node reserves 1 to 14
  for its own internal failures, so a runtime crash of the child can never be read as an oversize document.
- `pdfRenderFailure` translates `render` failures only. The model builder's other terminal failures
  (`Intl`/`Date` `RangeError`) reach the caller by identity and are recorded as an open item for P4b-3.

### Retirement before another worker claim (#200)

The runtime exposes its permanent unavailability as a read-only `retired` property.
It can be true alongside an independent document failure, including terminal size
refusal, or a successful sibling result. Do not infer lifetime from the document code.

P4b-3 must dedicate the renderer to `runNextPdfJob` across all clinics. Its in-memory
slot spans the claim and the entire awaited job, including process-group confirmation
and disposal. This deliberately serializes worker use of one instance while the API
retains its two pipelines. Never detach the render or race the callback against a
timeout that could release the slot early. Busy and retired refusals precede the
store call and create no attempt or ledger code.

There is no in-process replacement. On retirement the supervisor must stop this
worker and confirm its process tree is contained before starting a replacement.
An unavailable renderer cannot prove this by constructing another instance.
The admission helper remains unregistered.

### CI checks for the packaged toolchain

- One host-side script, `docker/tests/pdf-image-checks.sh`, serves both image jobs: the arm64 rejection and
  the in-image check under `--network none --read-only --cap-drop ALL --security-opt
no-new-privileges`. The sentinel match is anchored to the guard's own output line, because BuildKit also
  echoes the `RUN` command and the Dockerfile lines around the failing step. The script exists because the
  inline shell would have put `ci.yml` over the 300-line cap in `CLAUDE.md` §4.
- The in-image worker check proves the packaged tools and versions, the font hashes, the licences, the zero
  core limit, the non-root user, a real render with embedded fonts, the child's three refusals, the bridge's
  own oversize sentinel, the deployed adapter's construction and refusals, and a **total** rather than
  per-stage deadline. The last one is proven by two `/dev/shm` markers rather than by the wall clock, and
  was mutation-tested against a per-stage timeout and against a hardcoded 5 s bound.
- The pure font-assertion helper runs in the `verify` job, not inside the image jobs, where it could only
  prove that an image can start node.

## Consequences

The worker image now carries a pinned native dependency, so it must be rebuilt and re-checked whenever the
toolchain recipe, the fonts or the asset files change. Because both images consume the same repository
files, a change to `render.mjs` or to the fonts is a change to both images.

Two images build `qpdf-memory` separately, so the sentinel behaviour is verified in each of them. The
deadline markers need the container's default `/dev/shm` tmpfs; a runner started with `--ipc=none` fails
the check loudly rather than passing it silently.

Nothing is wired. There is no poller, no `main.ts` change, no configuration key, no log event, no HTTP
route and no activation; the logo is not rendered, because the worker has no medical-blob store and
`PdfBlobStore` has no `get`. `INVOICE_PDFS_ENABLED` stays off.

No SQL and no migration are part of this decision. The HOLD in ADR-0021 and ADR-0038 remains: this ADR does
not authorize applying `0077`-`0078`, deploying the worker image, or enabling invoice PDFs.

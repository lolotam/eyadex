# Invoice PDF worker execution (P4b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a claimed PDF job store a private artifact and become `ready`, in three bounded slices, still unregistered and still under HOLD.

**Architecture:** Pure domain rules decide the storage key, the byte bounds and the render-error → failure-code mapping. PostgreSQL adapters execute short `withTenant` transactions with conditional writes and rollback-on-miss, taking every deadline from the database clock. A worker S3 adapter enforces the `invoice-pdfs` key policy on a never-versioned bucket. No production composition imports any of it.

**Tech Stack:** TypeScript, Vitest, PostgreSQL 18, `@eyadex/db`, `@eyadex/secrets` (`SealedFile`, `FieldCipher`), `@aws-sdk/client-s3`, existing UUID `IdGenerator`.

---

## Owner decisions applied

| Decision               | Choice                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| Where rendering runs   | In the worker, behind `INVOICE_PDFS_ENABLED` at the composition root (slice P4b-3)                        |
| Slice size             | Three slices: P4b-1 storage + publication, P4b-2 renderer + worker image, P4b-3 poller + sweeper + wiring |
| `pdf_busy` persistence | Mapped to `store_unavailable`; **no new migration**                                                       |
| Download behaviour     | Asynchronous with a new `pdf_pending` contract code (slice P5, not in this plan)                          |
| Release                | HOLD stays; no staging migration without an owner-approved staging plan (ADR-0021)                        |

## Global constraints

- Base: `832c3efe`; keep PR177/178/187 and every HOLD unchanged.
- No SQL, migrations, API imports, renderer, poller, `main.ts`, module registration, HTTP, UI, workflow or Dockerfile changes in P4b-1. No new dependency: the worker already has `@aws-sdk/client-s3` and `@eyadex/secrets`.
- New code stays under `apps/worker/src/invoice-pdfs/` plus `apps/worker/src/shared/blob/s3-pdf-blobs.ts` and this plan.
- Every production operation runs as `eyadex_app` through `withTenant`; the owner role only seeds and inspects tests.
- Each file stays below 300 lines. Exported `domain/**` and `ports/**` declarations carry Arabic JSDoc with `@param`/`@returns`.
- Everything stays unregistered. No deployment, activation, shared migration or merge.

## Slice map

| Slice     | Scope                                                                                                                                                                                     | Status                    |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| **P4b-1** | Upload allocation, sealed PUT to a private PDF bucket, publication to `ready`, failure-code mapping                                                                                       | This plan, detailed below |
| P4b-2     | Worker-side renderer over `@eyadex/invoice-pdf/runtime`, worker image toolchain, fonts, assets, `pdf-limit-launcher` entrypoint, RLS render-input readers                                 | Outlined only             |
| P4b-3     | Per-clinic poller (claim → render → store → publish → heartbeat), platform-pool clinic sweeper, `INVOICE_PDFS_ENABLED` config, `main.ts` wiring, `cleanup_due_at` and orphan-upload sweep | Outlined only             |
| P5        | Artifact read + currentness re-check, permissioned download, `pdf_pending`, web states                                                                                                    | Separate plan             |

---

# Slice P4b-1 — storage and publication

## File map

- `domain/pdf-artifact.ts`: storage key shape, plaintext byte bounds, render/store error → `PdfFailureCode`.
- `domain/pdf-publication.ts`: the allowed upload/artifact transitions and the `ready_until` mirror rule.
- `ports/pdf-blob-store.ts`: `put`/`delete`/`exists` for the `invoice-pdfs` prefix.
- `ports/pdf-artifact-ledger.ts`: `allocateUpload`, `markUploaded`, `markUnknown`, `publish`, each answering `applied | own_success | lost_lease`.
- `persistence/pg-pdf-upload.ts`: allocation and upload state writes.
- `persistence/pg-pdf-publish.ts`: artifact insert plus the fenced `running → ready` flip.
- `persistence/pg-pdf-artifact-ledger.ts`: dependency-injected facade only.
- `shared/blob/s3-pdf-blobs.ts`: S3 client with the key policy and the never-versioned bucket check.
- `__tests__/pdf-job-fixtures.ts` _(modified)_: seed upload/artifact rows and **release the global admission capacity**.
- `domain/pdf-artifact.spec.ts`, `domain/pdf-publication.spec.ts`, `__tests__/pdf-job-upload.db.spec.ts`, `__tests__/pdf-job-publish.db.spec.ts`, `shared/blob/s3-pdf-blobs.spec.ts`.

### Task 1: Pure rules

**Files:** create both domain files and their specs.

- [ ] **Step 1: Write failing specs.** Cover: `pdfStorageKey` produces exactly `clinic/<clinicId>/invoice-pdfs/<jobId>/<uploadId>`; the key regex rejects a foreign prefix, a non-UUID segment and a path traversal; `pdfArtifactByteLength` refuses 0 and 5 242 881 and accepts 1 and 5 242 880; the failure mapping table below; `pdfReadyUntil` returns the artifact `expires_at` unchanged and refuses `null`.
- [ ] **Step 2: Run the specs and confirm the missing module failure.** `pnpm --filter @eyadex/worker test -- src/invoice-pdfs/domain`.
- [ ] **Step 3: Implement.**

  Failure mapping (no new code, no migration):

  | Cause                                                   | `PdfFailureCode`    | Why                               |
  | ------------------------------------------------------- | ------------------- | --------------------------------- |
  | `pdf_busy` (render queue full)                          | `store_unavailable` | transient, bounded 30/120 s retry |
  | store PUT/HEAD/DELETE unreachable or 5xx                | `store_unavailable` | transient                         |
  | database error                                          | `db_unavailable`    | transient                         |
  | lease lost, or an abort caused by the lease or deadline | `lease_expired`     | transient                         |
  | invalid model or render validation refusal              | `invalid_model`     | terminal                          |
  | rendered output above 5 MiB                             | `size_limit`        | terminal                          |
  | an explicit cancellation                                | `cancelled`         | terminal, distinct                |

  Two constraints the mapping must respect, because no migration may widen `error_code`:

  - An abort is **not** automatically a cancellation. An abort raised by the lease or the deadline maps
    to `lease_expired`; only an explicit cancellation maps to `cancelled`. Getting this wrong turns a
    transient condition into a terminal one and loses the job.
  - A permanent store failure (4xx other than 408/409/412/429, or a `ConfigurationError`) has **no terminal
    code available**. It maps to `store_unavailable`, burns the three attempts and then fails. The
    adapter must therefore log the real cause with a stable code (`pdf_store_rejected`,
    `pdf_store_misconfigured`) so a misconfiguration is visible instead of looking like flakiness. The
    classified error keeps the original as its `cause`, and a raw `ConfigurationError` from the boot-time
    bucket check is classified by name, so the real status, network code or variable names survive into
    the log. A `PUT` that answers 404 is a missing bucket or a wrong endpoint path and is therefore
    permanent; `delete` and `exists` answer 404 before any classification.
  - An unmapped error maps to `store_unavailable` **and** logs `pdf_failure_unmapped` with the original
    error, so a defect in the adapter cannot hide behind three retries.

  `pdfArtifactByteLength` records the **plaintext** length (`SealedFile.plainLength`), not `storedLength`: `invoice_pdf_artifacts.byte_length` is checked against 1..5 242 880, which mirrors the renderer's 5 MiB output cap, and sealed ciphertext is always larger.

- [ ] **Step 4: Re-run and commit.** `test(pdf): define artifact storage and publication rules`.

### Task 2: Private PDF object store

**Files:** create the port, `s3-pdf-blobs.ts` and its spec.

- [ ] **Step 1: Write the failing spec.** Key policy accepts only `^clinic/<uuid>/invoice-pdfs/<uuid>/<uuid>$` with each segment a canonical lowercase `8-4-4-4-12` UUID, defined once in `domain/pdf-artifact.ts` (`isPdfStorageKey`) and reused by the adapter; a 404 on `delete` is success; an unreachable store raises `pdf_store_unavailable`; `verifyBucket` on a versioned bucket raises `ConfigurationError` naming `INVOICE_PDF_BLOB_S3_BUCKET`; `put` sends `ContentLength = file.storedLength`, `ContentType = application/octet-stream` and `Tagging = eyadex-kind=invoice-pdf`.
- [ ] **Step 2: Run and confirm the missing module failure.**
- [ ] **Step 3: Implement** by mirroring `shared/blob/s3-export-blobs.ts` (path-style, explicit credentials, `requestChecksumCalculation: "WHEN_REQUIRED"`, 30 s control calls, 300 s PUT) with the `invoice-pdfs` policy. The adapter takes its options as constructor arguments and reads no environment variable; the env gate belongs to P4b-3.
- [ ] **Step 4: Re-run and commit.** `feat(worker): add the private PDF object store`.

### Task 3: Upload allocation and state writes

**Files:** create the port, `pg-pdf-upload.ts`, the facade and `pdf-job-upload.db.spec.ts`; modify the fixtures.

- [ ] **Step 1: Seed and write failing DB tests** as `eyadex_app`:

  - allocation succeeds for a live lease and stores `state='allocated'` with the deterministic key;
  - allocation is refused for a stale `attempt`, a stale `fence`, an expired `lease_until` and a job that is not `running`;
  - a second allocation for the same attempt returns the existing `allocated` row and writes nothing new;
  - a repeat allocation after `markUploaded` answers `own_success` and writes nothing;
  - a repeat allocation for an `unknown` row, or for an `allocated` row whose deadline has passed,
    answers `lost_lease`;
  - an allocation whose window closed between the read and the insert (the guard raises `pdf_upload_fence`)
    answers a miss and leaves no row;
  - `markUploaded` moves `allocated → uploaded`; a repeat call for an already `uploaded` row with the same
    `attempt`/`fence` answers `own_success` and writes nothing; from `unknown` it answers `lost_lease`;
  - a stale fence answers `lost_lease` and changes nothing;
  - a cross-clinic call sees nothing and writes nothing.

- [ ] **Step 2: Run and confirm the missing implementation.** `pnpm --filter @eyadex/worker test:db -- src/invoice-pdfs/__tests__/pdf-job-upload.db.spec.ts`.
- [ ] **Step 3: Implement.** Allocation is an `INSERT … SELECT` from the locked job row so the database clock owns every deadline:

  ```sql
  INSERT INTO invoice_pdf_upload_attempts
    (clinic_id,id,job_id,attempt,fence,state,storage_key,upload_deadline_at,created_at,updated_at)
  SELECT j.clinic_id,$2,j.id,j.attempt,j.fence,'allocated',
         'clinic/'||j.clinic_id::text||'/invoice-pdfs/'||j.id::text||'/'||$2::text,
         LEAST(j.lease_until,j.deadline_at),clock_timestamp(),clock_timestamp()
  FROM invoice_pdf_jobs j
  WHERE j.clinic_id=$1 AND j.id=$3 AND j.status='running'
    AND j.attempt=$4 AND j.fence=$5
    AND j.lease_until>clock_timestamp() AND j.deadline_at>clock_timestamp()
    AND LEAST(j.lease_until,j.deadline_at)>clock_timestamp()
  FOR UPDATE
  RETURNING id
  ```

  `markUploaded` and `markUnknown` are conditional updates on `(clinic_id,id,job_id,attempt,fence,state)`
  with `RETURNING`; zero rows throws a private `PdfUploadMiss` that rolls the transaction back, and a
  fresh tenant transaction rereads to answer `own_success` only when the persisted state matches this
  call exactly, otherwise `lost_lease`. Driver values are converted explicitly (`Number`, `BigInt`,
  `new Date`).

  **A miss is not only a zero-row result.** `invoice_pdf_upload_guard` raises `pdf_upload_fence` when the
  window closed between the statement's `clock_timestamp()` and the trigger's own read, and a unique
  violation (`23505`) can come from `(clinic_id, job_id, attempt)`, `(clinic_id, job_id, id)` **or**
  `(clinic_id, storage_key)`. The adapter treats the raised guard and any `23505` as a miss: roll back,
  reread in a new tenant transaction, then answer from the row that exists for this attempt and fence.

  **Allocation is re-entrant, and an attempt cannot be re-armed.** `eyadex_app` may update only
  `(state, writer_stopped_at, cleanup_due_at, deleted_at, terminal_at, updated_at)` on
  `invoice_pdf_upload_attempts`, so `upload_deadline_at` can never be refreshed. Allocation therefore
  first reads the row for `(clinic_id, job_id, attempt)` and answers from its state, with no insert:

  | Existing row for this attempt                                        | Answer                 | Caller behaviour                                    |
  | -------------------------------------------------------------------- | ---------------------- | --------------------------------------------------- |
  | none                                                                 | insert, then `applied` | upload                                              |
  | `allocated`, deadline in the future                                  | `own_success`          | reuse the same key and deadline                     |
  | `uploaded` or `published`                                            | `own_success`          | the attempt already progressed — never upload again |
  | `allocated` with a passed deadline, `unknown`, `deleting`, `deleted` | `lost_lease`           | record a failure and wait for a new attempt         |

  P4b-1 never resurrects an attempt and never re-arms a deadline.

- [ ] **Step 4: Re-run and commit.** `feat(worker): allocate and advance PDF upload attempts`.

### Task 4: Publication

**Files:** create `pg-pdf-publish.ts`, extend the facade, write `pdf-job-publish.db.spec.ts`.

- [ ] **Step 1: Write failing DB tests** as `eyadex_app`:

  - a live job with an `uploaded` attempt publishes: one `ready` artifact row, the upload becomes `published`, the job becomes `ready` with `ready_until = artifact.expires_at`, and `clinic_slot`, `lease_token`, `lease_until`, `deadline_at`, `next_attempt_at` and `error_code` are all NULL;
  - `cipher_key_version` equals `cipher.writeVersion` and `byte_length` equals the plaintext length;
  - a second publication for the same job is refused, and a repeat call after a lost connection answers
    `own_success` without writing a second artifact;
  - publication from an upload whose `attempt` or `fence` differs from the job's is refused;
  - publication after the lease expired is refused and changes nothing;
  - a cross-clinic publication is refused, and the published artifact row is invisible to the other
    clinic (zero rows) — the RLS negative for the table this slice starts writing;
  - a lost lease answers `lost_lease` after the reread;
  - a published job holds no global capacity: fill the admission cap, publish one job, then admit one
    more. `eyadex_app` cannot read `invoice_pdf_capacity`, so the proof is indirect or uses the owner
    role for inspection only.

- [ ] **Step 2: Run and confirm the missing implementation.**
- [ ] **Step 3: Implement** as one transaction, in this order:

  1. `SELECT … FROM invoice_pdf_jobs … FOR UPDATE`; require `status='running'`, the observed `attempt`/`fence`, and `lease_until` and `deadline_at` in the future.
  2. `SELECT … FROM invoice_pdf_upload_attempts … FOR UPDATE`; require `state='uploaded'` and the same `attempt`/`fence`.
  3. `INSERT INTO invoice_pdf_artifacts (clinic_id,id,job_id,upload_id,state,cipher_key_version,byte_length,published_at,expires_at) VALUES (…,'ready',$version,$length,clock_timestamp(),clock_timestamp()+interval '24 hours') RETURNING expires_at` — the trigger overwrites `published_at` and `expires_at`, the values only satisfy `NOT NULL`.
  4. `UPDATE invoice_pdf_upload_attempts SET state='published' WHERE … AND state='uploaded' RETURNING id`.
  5. `UPDATE invoice_pdf_jobs SET status='ready', ready_until=$expiresAt, clinic_slot=NULL, lease_token=NULL, lease_until=NULL, deadline_at=NULL, next_attempt_at=NULL, error_code=NULL, cleanup_due_at=NULL WHERE … AND status='running' AND attempt=$a AND fence=$f RETURNING id`.

  The job CHECKs force steps 3–5 to move together: `ready` requires `ready_until`, and a non-live status requires `clinic_slot` and the lease trio to be NULL. Any zero-row step throws a private `PdfPublishMiss`, rolls the whole transaction back, and rereads in a new tenant transaction.

  Publication needs no capacity bookkeeping: `invoice_pdf_capacity_change` is a constraint trigger that
  decrements `admitted` when a row leaves `queued|running|retry_wait`, and clearing `clinic_slot` frees
  the per-clinic slot. It fires at the end of the statement and takes the singleton row lock, so
  publications serialize globally — the ledger already documents that cost.

  The artifact triggers fire in name order — `invoice_pdf_artifact_clock`, then
  `invoice_pdf_artifact_lifecycle`, then `invoice_pdf_artifact_upload_guard` — and the last one stamps
  `published_at` and `expires_at` itself, so the values supplied in step 3 only satisfy `NOT NULL`.

- [ ] **Step 4: Re-run and commit.** `feat(worker): publish a ready PDF artifact`.

### Task 5: Documentation and full verification

- [ ] Append a P4b-1 section to `docs/adr/0038-bounded-pdf-job-ledger.md` describing the disabled upload, publication and object-store paths, and stating that the renderer, poller, sweeper, producers, HTTP answers and activation remain unimplemented.
- [ ] Run `pnpm --filter @eyadex/worker typecheck`, `lint`, `test`, `test:db` and `build`; all must pass with exact counts.
- [ ] Run Prettier on changed files and `git diff --check`; require no `db/sql`, workflow, `main.ts`, Dockerfile or API diff.
- [ ] Run `clean-code-guard` and `test-guard`; fix blocking findings and rerun affected gates.
- [ ] Commit docs as `docs(pdf): record the disabled artifact storage path` and deliver a Draft PR against `T3-CODE/p4a-invoice-pdf-lease`. No merge request and no HOLD lift.

## Open items for later slices

1. **Orphan objects.** An `unknown` or `uploaded` attempt that never publishes leaves an object and a row. The deleting/deleted transitions and the storage `delete` belong to the P4b-3 sweeper; P4b-1 only writes `unknown`.
2. **Retention function.** `purge_invoice_pdf_evidence()` takes no clinic argument while all three tables are `FORCE ROW LEVEL SECURITY` with a clinic-scoped policy, and the dispatcher never sets `app.clinic_id`. Verify it can actually delete before any slice relies on it; if it cannot, that is a separate decision (a per-clinic caller or a SQL change).
3. **`byte_length` semantics.** P5 must not use it as a content length for streaming; it records plaintext bytes. The object store reports the stored length.
4. **Render-time gates.** The worker image needs the core-dump policy launcher (`assertPdfDumpPolicy` fails closed) — P4b-2.
5. **Expiry has no owner — assign it before P4b-3 is called complete.** Nothing anywhere transitions a
   published job `ready → expired` or an artifact `ready → expired`. The consequences are not cosmetic:
   `ready` rows accumulate forever, `invoice_pdf_current_generation` (whose partial index includes
   `ready`) permanently blocks a new generation for that invoice version and render revision, and
   `purge_invoice_pdf_evidence()` only deletes artifacts in `deleted` and jobs in terminal states, so a
   `ready` artifact is never purged. The transitions are allowed by the guards — `ready → expired`
   requires `ready_until` to be cleared in the same write, and an artifact `ready → expired` passes the
   lifecycle guard — so this is missing work, not a schema limit. It belongs to the P4b-3 sweeper.

## Review verdicts

An independent read-only critique of this plan was started before implementation. Its stream ended
mid-report; the findings it had already reached were recovered from the run log and applied below.
Every finding was re-checked against `0077`/`0078` and the existing P4a code before being accepted.

| #   | Finding                                                                                                                                            | Sev | Verdict   | Reason                                                                                                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --------- | --------------------------------------------------------------------------------------------------------------------- |
| 1   | The upload guard can raise `pdf_upload_fence` after the statement's own clock check, and `(clinic_id, job_id, attempt)` raises `23505` on a repeat | P1  | accept    | A miss is not only a zero-row result; both now roll back and reread.                                                  |
| 2   | `upload_deadline_at` is not in `eyadex_app`'s UPDATE grant, so an attempt can never be re-armed                                                    | P1  | accept    | Allocation is now re-entrant within a live window, and an expired or `unknown` attempt must go through a new attempt. |
| 3   | `markUploaded` "refuses from `uploaded`" contradicts answering `own_success` for the same state                                                    | P1  | accept    | The idempotent repeat now answers `own_success`; only `unknown` or a stale fence answers `lost_lease`.                |
| 4   | An abort is not automatically a cancellation; a lease abort must stay transient                                                                    | P1  | accept    | Lease/deadline abort maps to `lease_expired`; only an explicit cancellation maps to `cancelled`.                      |
| 5   | A permanent store failure has no terminal code without a migration                                                                                 | P2  | accept    | Stated in Task 1 with the required log codes, so a misconfiguration is visible instead of looking like flakiness.     |
| 6   | An unmapped error hides a defect behind three retries                                                                                              | P2  | accept    | `pdf_failure_unmapped` is logged with the original error.                                                             |
| 7   | Publication needs no capacity bookkeeping, and the trigger serializes publications globally                                                        | P2  | accept    | Documented in Task 4; the ledger already accepts that cost.                                                           |
| 8   | Nothing owns `ready → expired` for the job or the artifact                                                                                         | P1  | accept    | Added as open item 5 and assigned to the P4b-3 sweeper.                                                               |
| 9   | Test gaps: artifact cross-clinic read, attempt mismatch, capacity leak, repeat publication                                                         | P1  | accept    | All four are now required in Tasks 3 and 4.                                                                           |
| 10  | The five-step publication order and the artifact trigger order are safe as written                                                                 | —   | confirmed | Traced against every guard, CHECK and trigger in `0077`/`0078`; no change needed.                                     |
| 11  | The re-entrancy rule is silent about `uploaded` and `published`, so a repeat allocation would answer `lost_lease` for our own success              | P1  | accept    | Task 3 now answers from a state table covering every upload state.                                                    |
| 12  | `23505` can come from `(clinic_id, job_id, id)` or `(clinic_id, storage_key)`, not only `(clinic_id, job_id, attempt)`                             | P2  | accept    | Any unique violation on the table is treated as a miss and decided by the reread.                                     |

A second, focused critique of the amendments was also started. Its stream ended the same way, with no
`result.json`; the two findings it had reached before that point are rows 11 and 12. Both critique
runs were recovered from their event logs rather than from a report.

## Phase 1 review outcomes (Tasks 1 and 2)

Two independent reviews of the Task 1 and Task 2 code (a read-only Antigravity Carbon run and an
independent MiniMax M4 verifier) both answered `changes required`. Everything they raised was applied
before the gates were re-run:

| #   | Finding                                                                                               | Sev | Verdict | Applied as                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------- | --- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 13  | `PdfCauseError` dropped the caught error, so the log lost the real status, network code and variables | P1  | accept  | The class takes `ErrorOptions`, the adapter passes `{ cause: error }`, and `pdfFailureFromError` answers `original: error.cause ?? error`.                           |
| 14  | `pdf_store_misconfigured` was unreachable: no store call throws `ConfigurationError`                  | P1  | accept  | `pdfFailureFromError` classifies a raw `ConfigurationError` by name, with a spec.                                                                                    |
| 15  | `404` in the transient set hid a permanent `PUT 404`, while `408` and `429` were treated as permanent | P1  | accept  | The set is `408/409/412/429`; a `PUT` 404 is `pdf_store_rejected`; both directions have specs.                                                                       |
| 16  | The key policy existed twice and `[0-9a-f-]{36}` accepted non-UUID segments                           | P1  | accept  | One canonical-UUID policy in `domain/pdf-artifact.ts`; the adapter calls it and `pdfStorageKey` validates before returning.                                          |
| 17  | No test covered an aborted `put`, the `ContentType`, or the error class and cause                     | P1  | accept  | Pre-aborted and mid-request abort specs assert the caller's reason survives; `put` asserts the octet-stream type; errors assert class, cause and preserved original. |
| 18  | The specs sampled the transition tables and hand-copied the cause list                                | P2  | accept  | Whole-table assertions and an iteration over `PDF_FAILURE_CAUSES`.                                                                                                   |
| 19  | `pdfFailureMapping` could answer `undefined` for an untyped cause                                     | P2  | accept  | `Object.hasOwn` guard throwing `TypeError("pdf_failure_cause_unknown")`, mirroring `pdfFailureOutcome`.                                                              |
| 20  | Two JSDoc blocks overstated what the transition check guarantees                                      | P2  | accept  | Both functions state that the database guards still apply, and the artifact table states the retirement order.                                                       |

### Open items this phase adds for later slices

6. **The abort reason contract belongs to P4b-3.** The adapter only preserves `signal.reason`; P4b-3
   must abort with `new PdfCauseError("pdf_lease_aborted")` or `new PdfCauseError("pdf_cancelled")`.
   A bare `controller.abort()` yields an `AbortError` that maps to `pdf_failure_unmapped`, which is
   safe but is logged as an adapter defect.
7. **`pdf_failure_unmapped` is not always a defect.** A key that fails the policy throws
   `invalid_pdf_key`, which has no terminal code without a migration, so P4b-3 must not treat every
   unmapped failure as a bug to retry.
8. **`INVOICE_PDF_BLOB_S3_BUCKET` needs a config schema entry in P4b-3**, the way
   `finance-exports/export-runtime-config.ts` resolves its own bucket name; otherwise the
   `ConfigurationError` points the operator at a variable that does not exist.
9. **Worker log events must be allowlisted in P4b-3.** `@eyadex/observability` replaces any worker log
   message that is not in `apps/worker/src/shared/log-events.ts` with `log message withheld`, so the
   events that carry `pdf_store_rejected`, `pdf_store_misconfigured`, `pdf_failure_unmapped` and the
   preserved error have to be added there.
10. **The renderer's error contract cannot express `size_limit` yet (P4b-2).**
    `packages/invoice-pdf/src/runtime/pdf-process.ts` raises `pdf_render_failed` for an output above
    5 MiB, a timeout and any non-zero exit alike, and caps `executionMs` at 5000 while ADR-0038 states
    a 60-second worker execution bound. P4b-2 must either distinguish the size overflow and the
    invalid model in the runtime or map them in the worker, and must reconcile the execution bound
    with ADR-0038 before the poller relies on it.
11. **`delete` and `exists` take no `AbortSignal`** (the port shape this plan specifies), so a 30 s
    control call cannot be cancelled by a lease deadline. Harmless while every write is fenced in the
    database; worth knowing before the P4b-3 sweeper is designed.

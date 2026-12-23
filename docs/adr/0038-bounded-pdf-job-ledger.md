# ADR-0038: Bounded tenant PDF job ledger

Status: accepted for the ledger design and staging validation. Production migration and activation remain on HOLD.
Date: 2026-11-07
Related: ADR-0022 (retention), ADR-0037 (renderer), ADR-0040 (artifact sealing); migrations 0077-0078.

## Context

The synchronous renderer retains its five-second API bound. The owner approved a
local worker candidate with a sixty-second execution bound, 100 admitted jobs
globally and 10 per clinic, and latest-version generation on demand if capacity was
unavailable. This does not authorize shared migrations, deployment or storage resources.

Three tenant ledgers separate jobs, upload attempts and artifacts. They must preserve
fencing and ambiguous-upload evidence without exposing patient rows to the platform
or granting the API direct deletion rights.

## Decision

- Enforce tenant RLS and composite tenant foreign keys on all three ledgers. Every
  tenant index starts with `clinic_id`; no global document index is introduced.
- Serialize global admission through a count-only infrastructure row. Its SECURITY
  DEFINER trigger belongs to NOLOGIN, NOBYPASSRLS `eyadex_pdf_capacity`. Runtime roles
  cannot directly access the row. Reusing either private role fails closed for LOGIN,
  SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE, REPLICATION or any role membership.
  A unique tenant-leading index enforces ten slots.
- Enforce capacity transactionally. The constraint trigger is initially immediate,
  preserving normal admission. Explicit deferral postpones enforcement until commit;
  committing over capacity still fails atomically. The rollback-only isolation suite
  defers the trigger so its fixtures never update or lock the live count. It always
  ends with ROLLBACK. Test this with a full, locked counter and separately verify that
  a deferred over-capacity transaction cannot commit.
- Lock the running job during upload allocation. Verify attempt, fence, unexpired
  lease, and upload deadline bounded by lease and execution deadline. Deleted storage
  evidence is terminal. Artifact insertion locks its upload and rejects deleting or
  deleted attempts; upload cleanup rejects an existing ready artifact. Both paths
  serialize on the upload row. Deleting records cannot return to a live state; expired
  or deleting artifacts cannot return to ready. Artifact publication and its 24-hour
  expiry are stamped from the current clock after upload serialization. Stored
  retention ages also use the current clock after row locks; purge cutoffs alone use
  a stable statement clock. Claims reject past deadlines; allocation checks
  expiry after acquiring the job lock. Expired old leases cannot be renewed. Publication/currentness and storage reconciliation remain
  separate, unimplemented release gates.
- Assign the tenant-scoped SECURITY DEFINER purge to NOLOGIN, NOBYPASSRLS
  `eyadex_pdf_retention`, with a fixed search path and forced RLS. Only
  `eyadex_dispatcher` can execute it; runtime roles receive no direct DELETE.
  Unknown/published objects are ineligible. Deleted evidence and terminal unreferenced
  jobs retain the approved seven-day window, with at most 100 deletions per table per call.
  Server triggers stamp job updates, upload terminal age and evidence deletion age;
  caller-supplied backdating cannot shorten the retention period.
- Match partial tenant-leading indexes to purge cutoff and ordering columns. Use
  stable statement timestamps for indexable cutoff bounds. Retain separate scheduling
  indexes for later worker cleanup.
- Increment guarded display revisions on current patient-name or clinic/branch
  branding changes. Future publication must combine these with invoice version and
  revalidate access/currentness before delivering a stored result.
  Migration 0077 replaces existing table-wide runtime UPDATE grants on clinics, branches
  and patients with grants on the existing columns except `pdf_display_revision`.
  The grants described in 0053 reflect that earlier baseline. Future writable columns need
  explicit grants. Existing SELECT and INSERT grants are unchanged.

## Consequences

The global row intentionally serializes admission changes: an enforceable hard bound
costs contention. Throughput, crash containment, native performance, maximum-logo and
end-to-end staging proof remain independent HOLD gates.

There is no enqueue, retry scheduler, worker, storage encryption, cleanup executor,
polling or activation in this slice. Only a separate owner decision can authorize a
shared migration or production change.

CI covers real LOGIN-role negatives, admission concurrency, rollback under a locked
full counter, and all table mirrors. Cloned databases reapply 0022's database-level
TEMPORARY revocation because template cloning does not preserve database ACLs.

## P3b: disabled current-version admission

`RequestInvoicePdf.request` is an internal, unregistered composition seam. It receives
an existing trusted `withTenant` transaction and reloads membership, subscription,
feature and permission facts before invoice visibility. It locks the patient before
the invoice, then reads the patient display revision and locks branch then clinic
display revisions through owner-provided ports. Renderer revision is deployment
configuration, never a request field. The job identity uses the current invoice
version and all four renderer/display revisions. It emits neither an outbox event
nor a successful-open audit and changes no public response or production binding.

Call it before acquiring locks later than its source locks. A caller that already
owns the patient/invoice locks can compose it into the same business transaction.
A per-clinic admission advisory lock follows those source locks and serializes slot
selection. Identical current work is reused; obsolete live work becomes superseded,
loses its lease/slot and advances its fence. Evidence remains. Expired ready jobs do
not satisfy a request. No deferred-intent backlog is written.

Insertion uses awaited guarded `Tx.transaction` savepoints. Only the exact global
capacity CHECK or clinic slot unique constraint becomes `saturated`; the caller's
invoice transaction remains usable. Other faults propagate through the existing
database sanitizer, now exported for this internal boundary. Generation dedup is
decided under source/admission locks, not by swallowing arbitrary unique violations.
The job row is the durable admission record. Existing database capacity triggers
remain authoritative; no migration changes are part of P3b.

The executable runtime proof uses the compiled implementation, actual LOGIN
`eyadex_app` wrapper, identity access adapter and owner revision adapters. CI runs
it in a separately cloned baseline database. It covers concurrent identical requests,
real permission/tenant negatives, revision invalidation, stale-running fencing,
rollback, both limits, invoice commit on saturation and sanitized unrelated faults.
It releases the global capacity it consumes when it ends, so a shared database keeps an
empty counter for the next suite.
All existing worker, storage, staging, migration and release HOLDs remain.

## P4a: disabled worker lease lifecycle

`PgPdfJobStore` implements an unregistered worker-side claim, heartbeat and failure
boundary without changing the ledgers or any production composition. `claimNext`
recovers at most twenty expired running rows per tenant transaction, then claims the
oldest due queued/retry job with `FOR UPDATE SKIP LOCKED` and compare-and-swap writes.
Every decision rereads the clock after acquiring its row lock and repeats the live or
due predicate in the mutation. A no-candidate answer commits completed recovery; a
selected-claim miss rolls the whole transaction back, while a recovery miss propagates.

Claims install a generated lease UUID and a sixty-second lease/deadline, incrementing
both attempt and fence. Expired running work cannot renew directly: it becomes
`retry_wait` with the original transient code and a 30- or 120-second delay, or `failed`
after the third attempt. Retry retains the original clinic slot; terminal outcomes
release it and all lease/scheduling fields. `cancelled` remains distinct from `failed`.

Heartbeat and failure writes require the complete clinic/job/attempt/fence/token identity
and live lease and deadline. Heartbeat is capped by the existing deadline. Failure uses
the pure three-attempt/two-retry policy. Zero-row writes roll back and are reread in a
new tenant transaction; `own_success` requires the exact persisted attempt/fence, error,
retry count, terminal shape and 30/120-second schedule. Real PostgreSQL tests cover
competing claims and recovery, cross-clinic denial, lock-wait expiry, rollback, stale
identities, exhaustion and terminal outcomes as the actual `eyadex_app` LOGIN role.

The admission counter is global and never rolls back, so the real PostgreSQL tests release
the capacity they consume: the synthetic tenant rows are cancelled before each test and
after the suite, instead of relying on a manual reset of a shared database.

Publication/currentness, producers, polling, model loading, rendering, storage,
encryption, cleanup execution, HTTP responses and activation remain unimplemented and
under their existing HOLDs. No migration, worker registration or deployment is included.

## P4b-1: disabled artifact storage and publication

`PgPdfArtifactLedger` implements an unregistered worker-side upload-attempt ledger and
artifact publication without changing the ledgers or any production composition. Every
operation runs as `eyadex_app` through `withTenant`; nothing imports it.

Allocation locks the job before checking an existing attempt. The database sets the upload
deadline to `LEAST(lease_until, deadline_at)`. Only a newly inserted allocation (`applied`)
returns a storage key and permits one PUT. For an existing `allocated` attempt, the reader
checks the running job, attempt, fence, lease, deadline and upload window after the lock.
A live match returns `own_success` without the key. A stale job or closed window returns
`lost_lease`. The same checks apply after a guard or uniqueness error rolls back the insert.
An `uploaded` or `published` row only confirms the persisted state. Other states return
`lost_lease`. The conditional `markUploaded` and `markUnknown` writes record evidence even
if the job was superseded while the PUT was in flight. They cannot authorize publication.

Publication is one transaction: lock the job row, recheck liveness after the lock, lock the
`uploaded` attempt, insert the `ready` artifact, move the attempt to `published`, and move the
job to `ready` with `ready_until` equal to the artifact's `expires_at` and every lease column
cleared. The one-ready constraint and the existing guards force the three rows to move
together. The job guard does not check the lease clock on `running → ready`, so the adapter
repeats both clock predicates after the row lock and on the final write. A zero-row step rolls
back and rereads in a new tenant transaction; `own_success` requires the exact persisted job,
attempt, artifact and payload (`cipher_key_version`, `byte_length`) that this call would have
written.

`S3PdfBlobs` writes private objects under
`clinic/<clinicId>/invoice-pdfs/<jobId>/<uploadId>` on a bucket that must not be versioned,
tags them `eyadex-kind=invoice-pdf`, and refuses any other key shape. It reads no environment
variable; the bucket name and the feature gate belong to the composition root in P4b-3.
`byte_length` records the plaintext length the domain validates against 1..5 242 880; the
object store reports the stored length. PUT uses `If-None-Match: *` to prevent replacement.
A source stream error aborts the request. A conflict, timeout or uncertain response never
proves that this writer stored the object. The future poller must not publish on that basis
or repeat the PUT. It must preserve the attempt for reconciliation and use a new attempt
for any subsequent write. Verify conditional PUT support before activating a storage backend.

Real PostgreSQL tests cover allocation, both conditional writes, publication, lock-wait expiry,
cross-clinic denial, byte bounds and capacity release as the actual `eyadex_app` LOGIN role.

The renderer, poller, sweeper, producers, HTTP answers, download path and activation remain
unimplemented and under their existing HOLDs. No migration, worker registration or deployment
is included.

## P4b-3a: fenced supersession and checked publication

Still unregistered: `PgPdfJobStore` and `PgPdfArtifactLedger` gain operations, and nothing
imports them outside tests. Every operation runs as `eyadex_app` through `withTenant`. No
migration, worker registration or deployment is included.

`supersede` retires the caller's own live job when its inputs are stale. It requires the
complete live fence after the job lock and repeats it on the write, so an old caller can never
retire a newer attempt. The row becomes `superseded` at fence plus one with its lease, slot and
schedule cleared; evidence stays. Admission writes the same tuple, so `own_success` on the reread
means "confirmed retired", never "retired by this caller".

Publication is checked. It takes the lease identity, the rendered patient and branch, and the
trusted renderer revision. One tenant transaction locks `patients`, `invoices`, `branches` and
`clinics` `FOR SHARE` in admission's order, then the job `FOR UPDATE`, then the uploaded attempt
`FOR UPDATE`, and only then reads every fact in one statement. Ownership, including the lease
token on the post-lock row, is decided before currentness: an unowned job is answered without one
fact being read. A liveness or clock value is always read in a statement of its own after every
lock the transaction can wait on, because a value computed inside a locking statement, or before a
later lock wait, predates that wait. The finance feature is read after the clinic lock, because
the platform locks `clinics FOR UPDATE` before it changes `clinic_features`. `pdfPublishDecision`,
a pure function, answers `publish` or refuses with `ineligible`, `renderer_mismatch` or `stale`,
in that order; a refusal rolls back and writes nothing. A lock stops changes, not time. The lease
and the deadline, captured on the locked job row where they cannot change, are therefore compared
with the database clock after the job lock, again after the upload-attempt lock, and once more
after the last write, which clears them and can wait for the capacity row. The lease is compared
before the subscription, so a lease that lapsed during that wait answers `lost_lease` even when the
subscription lapsed in the same wait; the subscription is compared last, immediately before the
commit. `FOR SHARE` blocks the branding and status updates that bump `pdf_display_revision`
without serializing unrelated invoices; `FOR KEY SHARE` would not block them and `FOR UPDATE` would
serialize them.

The follow-ups are composed in P4b-3b: `stale` leads to `supersede`, `ineligible` to
`recordFailure(…, "cancelled")`, and `renderer_mismatch` to no write at all. A worker never
supersedes a job that another renderer deployment admitted. By the owner's decision of
2026-12-23, a job whose clinic is suspended, expired or without finance ends `cancelled` with
`error_code='cancelled'` through the existing failure path, which releases slot and capacity
without a migration.

Every miss rolls the whole transaction back and is answered from a fresh reread in a new tenant
transaction: a step that returns no row, an unowned job, a lapsed lease or a refusal. `own_success`
is answered only when this exact publication is visible, meaning the whole lease identity including
the immutable invoice id, invoice version and render revision. An error raised after the publication
transaction's body completed is followed by the same fresh reread, and otherwise the original error
is rethrown, because only such an error can hide a committed publication: the wrapper commits only
after the body resolves. Any other error, raised inside or before the body, is rethrown at once,
without a second transaction: during an outage that attempt would wait for a connection a second
time, past the publication reserve. The reread is not limited to
`DatabaseError`. A lost `COMMIT` acknowledgement arrives from the driver as a plain error
(`CONNECTION_CLOSED`), because `withTenant` converts only server-reported failures. An exception
never answers `lost_lease`, a refusal or a failure, and never downgrades a committed publication.
A reread that fails itself never replaces the original error: the caller always receives the error
that followed the commit, so a committed publication is never reported as a different failure.

`writer_stopped_at` is written by exactly two paths: `markUploaded`, because the single
acknowledged PUT completed, and `markUnsent`, because the allocation was aborted before any PUT
was sent (`allocated → unknown`). `markUnknown` leaves it null and schedules a cleanup recheck.
The `0077` check then keeps every unproven row out of `deleting`. Each of the three writes
confirms on its reread only the exact row it would have written: an `uploaded` row with the stamp,
an `unknown` row with it, and an `unknown` row without it. A row another write produced is
answered `lost_lease`.

`allocateUpload` requires the full job fence including the lease token for its insert and for a
live reuse. Claims and allocations return database-clock remaining durations, `deadlineRemainingMs`
and `uploadRemainingMs`, for the monotonic budgets of P4b-3b; the `Date` fields remain evidence
only.

`own_success` for a committed retry accepts `updated_at + delay − 1 s ≤ next_attempt_at ≤
updated_at + delay` (#199). The schedule expression is evaluated before the job-clock trigger
stamps `updated_at`, so a genuine write can only be earlier. The upper bound, the other tier and a
missing schedule are still rejected exactly.

## P4b-3b: execution under one deadline

Still unregistered: `createPdfJobExecution` composes operations that nothing imports outside tests.
Every tenant read or write runs as `eyadex_app` through `withTenant`. No migration, worker
registration, runtime configuration or deployment is included.

**One renderer prefix owns its jobs.** `PgPdfJobStore` is constructed with the worker's trusted
renderer revision. `claimNext` selects, and its expired-lease recovery recovers, only jobs whose render
revision carries that prefix; a foreign row is skipped and is not counted against the twenty recovered.
Recovery is a failure write, so leaving it unfiltered would let a worker fail the job of another
deployment. A worker therefore never leases, fails or supersedes a job that another renderer deployment
admitted, which completes the rule the publication refusal `renderer_mismatch` started. The cost is
accepted and recorded: a job of a retired prefix keeps its slot until a worker of that prefix drains it.
A prefix is retired only after its jobs are drained, and a live job of a missing prefix is an operator
condition that no other worker may resolve. The filter is not indexed: a clinic holds at most ten live
jobs, and this slice changes no schema.

**The clock after the last write (#206).** `supersede`, and `recordFailure` when its outcome is
terminal, compare the lease and the deadline captured on the locked job row with the database clock in
a statement after the write. Only a terminal write can wait, for the capacity row. A lease that lapsed
during that wait rolls the transaction back and answers `lost_lease`; the job stays `running` for
expiry recovery.

**Eligibility before printable data.** Before one printable column is read, one statement inside the
tenant boundary reads the clinic's status, subscription and finance feature and applies the same pure
rule publication applies, `pdfClinicEligible`. A clinic that is suspended, expired, without finance or
not visible ends the job `cancelled` through the existing failure path. Publication checks the same
facts again under the clinic lock, so a change between the two reads is still caught before anything is
published.

**Sealing.** An artifact is sealed for the place and with the key ring of ADR-0040: `pdfSealRef(jobId, uploadId)`
is the authenticated field reference, so an artifact of one clinic never opens as an artifact of another place.
The plaintext length is validated before the allocation and again on what was sealed; the ledger records that
length and the cipher key version, never the stored length. The sealed file is disposed in `finally` on every
outcome, and a disposal that cannot be confirmed is reported, never hidden.

**One budget, one heartbeat.** The attempt samples a monotonic clock as its first statement and derives one
budget from the remaining duration the claim returned on the database clock: a cutoff fixed at entry plus that
duration less a 500 ms arrival allowance, which never moves. Neither a heartbeat nor the host clock creates time.
Of what remains, 5 s are reserved for publication; work is the rest. A render is admitted only with 38 s of
work, the renderer's 30 s limit for preparation and execution together, its 2 s queue, confirmation, disposal and
the reserve. The budget is rechecked before every external effect: before the allocation, and as the cap of
every logo fetch and every upload. One heartbeat serves the attempt: one serialized beat every 10 s, so an
outage never queues beats, and a liveness beat before the upload. A beat that answers `lost_lease`, or throws,
aborts the attempt's work with a fixed cause, `pdf_lease_lost` or `pdf_db_unavailable`; the runner's shutdown
signal aborts it with `pdf_lease_aborted`. A heartbeat can never extend the deadline, because the database caps
it there. The render is awaited to completion on every path, an abort included, and its result is dropped when
the attempt stopped meanwhile. After an acknowledged upload the publication is always attempted while the
attempt is not stopping, because the database clock is authoritative there.

**The order of an attempt.** The stopping check; eligibility; the render inputs; the model, where any builder
exception is `invalid_model`; admission and the render; the length; the allocation; the seal; the liveness beat;
one upload; the evidence; the publication; and in `finally` the end: stop the heartbeat and drain its beat,
dispose the sealed file, write the upload evidence, and only then the single fenced write on the job. A
`TypeError` or `RangeError` raised by the execution itself is rethrown after that cleanup with no fenced write:
it is an invariant fault that must not be retried as a store failure.

**The logo.** The print snapshot carries only a key. A null key touches no storage. A key must be exactly
`clinic/<leased clinic>/logo/<uuid>` in canonical lowercase, or the attempt fails `invalid_model` before any
request. The worker fetches it lazily, inside the callback the renderer calls once it has admitted the render,
capped at the smaller of 10 s and the work left at that moment. A slow fetch is therefore a store failure that
can never reach the renderer's own limit, so it does not retire the renderer. Once the attempt is stopping the
callback refuses without a fetch. Only PNG or JPEG bytes up to 1 MiB are accepted, on the signature, and are
written to a private directory (0700) as one file (0600) that the shared runtime owns and disposes exactly
once. A configured logo that cannot be read fails the attempt; there is no logo-less fallback. The shared
runtime refuses a logo whose root is not absolute or whose name is not a single segment (#195). `S3PdfLogos` is
a separate read-only adapter: `GET` is the only verb it sends, and a bucket it names missing is a
misconfiguration, as in the PDF store.

**Evidence before the terminal write.** An acknowledged upload permits `markUploaded`. An attempt that holds an
`applied` allocation and stops before its upload tries `markUnsent`, whatever the stop reason. An upload that was
called and failed or was aborted permits `markUnknown` only. `uploadLeftUnresolved` is true after any failed or
aborted upload, and when the evidence write answered `lost_lease` or threw; only a publication that applied
clears it, because the row is then provably `published`. An allocation other than `applied` writes nothing to
storage and records `store_unavailable`. `own_success` cannot grant an upload. `lost_lease` may mean an upload
window that closed under a job that is still ours, which the fenced failure write moves to its retry, or a job
that is no longer ours, which the same write answers `lost_lease` so that nothing is recorded. The execution
never retries a key, never publishes from `exists`, and never deletes on this path.

**Classification.** An error raised by the renderer is classified inside the execution through `pdfRenderFailure`
before `pdfFailureFromError`, so it never depends on the adapter: `pdf_invalid_model` is `invalid_model`,
`pdf_size_limit` is `size_limit`, `pdf_lease_aborted` and `pdf_lease_lost` are `lease_expired`,
`pdf_db_unavailable` is `db_unavailable`, and anything else is `store_unavailable` with its log code, among
them `pdf_render_failed`, `pdf_renderer_unavailable`, `pdf_store_rejected`, `pdf_store_misconfigured` and
`pdf_failure_unmapped`. A lost lease ends the attempt with no write on the job.

**Database failures.** `pdfDbFailure` sits on the adapter boundary of the four PostgreSQL adapters, around the
whole call and therefore around the reread too: a `PdfCauseError`, `TypeError` or `RangeError` passes as it is,
and anything else leaves as `pdf_db_unavailable` with the original error as `cause`, so a log line never
carries connection details.

**The store.** `S3PdfBlobs` builds its client with one attempt, so the SDK never resubmits an upload. The
caller's signal is the only deadline of an upload and the adapter keeps no fallback; an aborted caller gets its
own reason back, never a classification. `NoSuchBucket` is a misconfiguration on every operation, recognised by
the error code the SDK parsed from the response body and never by the 404 status alone. A `HEAD` answer carries
no body and can never name it, so `exists` confirms the bucket with one `GetBucketVersioning` on the same
bucket, under the same signal and a 30 s cap, before it answers `false`: a bucket the store names missing is a
misconfiguration, a bare 404 keeps the reading of an absent object, and any other failure of that check is thrown
and classified. The cost is one control request per absent object. An upload settles only after its ciphertext
stream has closed, so the caller disposes the sealed file after the bytes are done.

**The result.** `PdfJobResult` carries codes only: the outcome, and for a failure its code, its log code and
whether the fenced write applied, with `spoolLeftBehind` and `uploadLeftUnresolved` on every variant. No
identifier, key or error text is in it, and the execution logs nothing; reading `retired` and logging the result
belong to the supervisor of P4b-3d.

The composition root that constructs these adapters, the poller, the sweeper and the startup `verifyBucket` call
are P4b-3d. A real bilingual render with a maximum logo was not run on the machine that wrote this slice,
which has no Typst toolchain; it stays a staging gate.

The slice is delivered as two pull requests, because measured against `main` it was above the 5,000-line ceiling of `CLAUDE.md` §2. PR #208 carries the lease operations, the eligibility reader, the seal reference, the store hardening, the logo source and the budget rule; the second carries the execution described here, on top of it.

## Release boundary (unchanged)

The [isolation checks](../specs/invoice-pdf-ledger-isolation.md) support the rollout gap.
On 0076 the suite explicitly reports skipped PDF checks. After migration, require the
included result. A skip cannot certify the new baseline.

The owner approves the migration PR after review and CI. Merging changes the baseline
and triggers application deployment. Application startup never runs migrations.
The orchestrator runs `db/migrate.sh` separately under CLAUDE §5.1. It applies **all**
pending files in order. The HOLD is operational and the runner has no skip switch.
Until the owner approves production application, hold every production baseline run
that would include 0077–0078, all later migrations and dependent releases.

Before that operation, record a database snapshot receipt, inspect pending files and
schedule a low-traffic window with bounded lock and statement timeouts. Migration 0077
validates checks on live tables and holds exclusive locks until its transaction ends.
On timeout, stop and inspect migration status before deciding whether to retry. Verify
both files and run the rollback-only isolation suite before any dependent rollout.
Worker activation and storage provisioning remain separate decisions.

# ADR-0041: Execution of an invoice PDF job under one deadline

Status: accepted for local implementation and review only. Nothing is registered, migrated, provisioned
or activated; `INVOICE_PDFS_ENABLED` stays `false`.
Date: 2026-12-23
Related: ADR-0038 (job ledger and its fenced writes), ADR-0039 (worker renderer), ADR-0040 (artifact
sealing), migrations 0077-0078.

## Context

ADR-0038 holds the ledger and the fenced operations built on it, one section per slice. P4b-3b adds the
operations an execution needs and the execution that composes them. A fourth section there would carry
that file past the 300-line limit of `CLAUDE.md` §4, so the decisions of this slice are recorded here.
The task list and the contract both sides code against stay in the P4b-3 plan.

The owner decided on 2026-12-23 how a blocked clinic ends its job and which key ring seals an artifact
(ADR-0040). Measured against `main`, the slice was above the 5,000-line ceiling, so it is delivered as
two pull requests: the operations come first and stand on `main` alone, and the execution that composes
them comes second, on top of the first.

Still unregistered: nothing this record describes is imported outside tests. Every tenant read or write
runs as `eyadex_app` through `withTenant`. No migration, worker registration, runtime configuration or
deployment is included.

## Decision

### The operations (first pull request)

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

**Sealing reference.** `pdfSealRef(jobId, uploadId)` is the authenticated field reference of ADR-0040:
`{ table: "invoice_pdf_upload_attempts", column: "content", rowId: jobId + "/" + uploadId }`, built from
two identifiers that exist before the first upload, each a canonical lowercase UUID or a `TypeError`. An
artifact of one clinic, or of one upload attempt, never opens as an artifact of another place. The
sealing itself is an act of the execution.

**Database failures.** `pdfDbFailure` sits on the adapter boundary of the four PostgreSQL adapters, around
the whole call and therefore around the reread too: a `PdfCauseError`, `TypeError` or `RangeError` passes
as it is, and anything else leaves as `pdf_db_unavailable` with the original error as `cause`, so a log
line never carries connection details.

**The store.** `S3PdfBlobs` builds its client with one attempt, so the SDK never resubmits an upload. The
caller's signal is the only deadline of an upload and the adapter keeps no fallback; an aborted caller gets
its own reason back, never a classification. `NoSuchBucket` is a misconfiguration on every operation,
recognised by the error code the SDK parsed from the response body and never by the 404 status alone. A
`HEAD` answer carries no body and can never name it, so `exists` confirms the bucket with one
`GetBucketVersioning` on the same bucket, under the same signal and a 30 s cap, before it answers `false`:
a bucket the store names missing is a misconfiguration, a bare 404 keeps the reading of an absent object,
and any other failure of that check is thrown and classified. An upload settles only after its ciphertext
stream has closed, so the caller disposes the sealed file after the bytes are done.

**The logo source.** `S3PdfLogos` is a separate read-only adapter: `GET` is the only verb it sends, one
attempt per request, the key and the timeout verified before any request, the 1 MiB limit enforced on the
bytes that arrive and not on the announced length, and the caller's abort reason returned verbatim. A
bucket it names missing is a misconfiguration, as in the PDF store. `pdfLogoFile` writes one private
directory and one file that the shared runtime owns and disposes exactly once; a directory that cannot be
created fails as a render failure, as a file that cannot be written does. The shared runtime refuses a
logo whose root is not absolute, whose name is not a single segment, or where either holds a NUL byte
(#195), because both become arguments of the child process. That makes a prepared logo safe to hand to
it.

**The budget rule.** `pdfJobBudget` is recorded here and lands with the operations, because nothing in
it touches a lease: the cutoff is the monotonic entry time plus the remaining duration the claim returned
on the database clock, less a 500 ms arrival allowance, and it never moves. Neither a heartbeat nor the
host clock creates time. Of what remains, 5 s are reserved for publication; work is the rest.

### The execution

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
every logo fetch and every upload. The upload window is measured from the allocation on the same clock, so
the time spent sealing is taken out of it, and an upload that its own cap stops ends with the fixed cause,
whatever error the store raises for it. One heartbeat serves the attempt: one serialized beat every 10 s, so
an outage never queues beats, and a liveness beat before the upload. Exactly one timer is armed at any
moment, because a beat that starts on demand takes the place of the periodic one. After `stop()` no beat
starts, not from a timer and not from `check()`, and `stop()` returns only after the beat in flight has
settled, so the store hears nothing more from that attempt; `check()` after a plain stop rejects
with `pdf_lease_aborted`. A beat that answers `lost_lease`, or throws,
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
callback refuses without a fetch, and it refuses again between the fetch and the file, so a stopped attempt
writes no logo file. Only PNG or JPEG bytes up to 1 MiB are accepted, on the signature, and are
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
`pdf_failure_unmapped`. A lease the heartbeat has already lost ends the attempt with no write on the job,
whatever the plan was: a failure, a cancellation and a supersession are then answered `lease_lost` without
their fenced write, because the job is no longer this attempt's. Only the publication's own answer stands,
and an invariant fault still rethrows after the cleanup.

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

## Consequences

- A job whose clinic is suspended, expired or without finance ends `cancelled` with no schema change;
  the existing failure path releases its slot and the capacity.
- The eligibility read takes no lock. A clinic that changes between that read and the publication is
  caught by the publication's own check, so the attempt may render work that is then refused `ineligible`
  and cancelled.
- The renderer prefix filter has no index and needs none at ten live jobs per clinic. A deployment may
  retire a renderer prefix only after its jobs are drained.
- `exists` costs one control request per absent object, and a missing bucket fails closed as
  `pdf_store_misconfigured` instead of reading as an absent object.
- The caller's signal is the only deadline of an upload, so every caller passes one.
- One heartbeat timer: a liveness beat postpones the next periodic beat by one interval, and after
  `stop()` the attempt shares the job's row with no beat of its own.
- A lease the heartbeat reports lost outranks what the attempt decided. Its last failure, cancellation
  or supersession is neither written nor reported, so a supervisor reads `lease_lost` and never a
  recorded failure for a job that stopped being this attempt's.
- The upload window starts at the allocation, so a slow seal shortens the upload.
- A real render with a maximum logo and a live store were not exercised on the machine that wrote
  this slice; they stay staging gates.

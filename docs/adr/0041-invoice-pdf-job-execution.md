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

### The execution (second pull request)

The execution that composes these operations under one budget and one heartbeat, the logo fetch inside
the renderer's callback, the evidence writes and the failure classification are the second pull request
of this slice. This section is written there.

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

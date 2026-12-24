# ADR-0042: Expiry, cleanup and scoped purge of invoice PDF evidence

Status: accepted for local implementation and review only. Nothing is registered, migrated, provisioned
or activated; `INVOICE_PDFS_ENABLED` stays `false`.
Date: 2026-12-23
Related: ADR-0038 (job ledger, evidence tables, purge function), ADR-0040 (artifact sealing), ADR-0041
(execution and the evidence it writes), migrations 0077-0078.

## Context

ADR-0038 defines the evidence of an invoice PDF job: upload attempts in six states, artifacts in four,
the stamps that make deletion safe, and the tenant-scoped retention function `purge_invoice_pdf_evidence()`.
ADR-0041 defines how one execution writes that evidence: `markUploaded` and `markUnsent` are the only paths
that stamp `writer_stopped_at`, and `markUnknown` leaves it null on purpose. Nothing yet expires a ready
artifact, reclaims a private object, or moves evidence to `deleted`: `expired` is written by nothing, and no
TypeScript calls the purge. P4b-3c adds both, as three pull requests: expiry and the deletion protocol,
independent scans and unproven evidence, and the scoped purge. The task list and the contract both sides
code against stay in the P4b-3 plan.

Still unregistered: nothing this record describes is imported outside tests. Every tenant read or write
runs as `eyadex_app` through `withTenant`; the purge alone runs as `eyadex_dispatcher`. No migration, worker
registration, runtime configuration or deployment is included.

## Decision

**Writer cessation is the gate, and it cannot be proved from here.** Only an acknowledged single PUT or
positive evidence that no request was sent stamps a row. An `allocated` row, or an `unknown` row written by
`markUnknown`, is never moved to `deleting`, and no object is deleted for it. The store offers no fence a
sweeper could use, and an abort, a passed deadline, a miss on `HEAD` or an exited process do not prove that
a crashed or ambiguous PUT left no object or cannot still land one. Such rows are kept, looked at again on
a bounded schedule and counted, so the supervisor can alert on their age. A job that owns one is never
purged.

**One locked step per upload row.** Whatever finds a row, a due job or one of the independent scans, it goes
through one transaction: locks in the order job, upload, artifact, the facts read again after the locks, one
pure rule, and at most one transition. The rule gives a `deleting` row that is due a resume, a stamped row
in `unknown`, `uploaded` or behind an `expired` artifact a deletion, a `published` row behind a `ready`
artifact of a terminal job a retirement and a deletion, an unstamped row that is no longer live a recheck,
and everything else a reason to leave it. A shape the database would refuse to delete, or that no write of
the step could lawfully reach, is one of those reasons: it is counted and never blocks the sweep of its
clinic. Two sweepers therefore never begin the same row, and a deletion already begun may be resumed by
both at once, which is harmless: the store calls are idempotent and only one of them finishes the row. A
row whose facts changed while the step waited is decided on what it reads then.

**Deletion proves absence.** The transition to `deleting` is committed with a bounded reconciliation time
before any store call. The key is recomputed from the clinic, job and upload ids, and nothing is sent when
the row's key differs. The sweep calls `DELETE`, where absence is a success, then `HEAD`, which answers
absent only after the store itself confirmed the bucket. An upload that begins its deletion takes an
`expired` artifact of its own to `deleting` with it. An absent object moves the artifact and the upload
to `deleted` together in one transaction, with the database stamps. A present object or a store failure
reschedules the row and claims nothing. An interrupted deletion resumes when due with the same key and the
same proof, so a second sweep is harmless and a lost response costs one repetition.

**Expiry releases the generation.** The scan starts from artifacts that are `ready` and due behind a `ready`
job, at most twenty per clinic. A terminal job's `ready` artifact is not counted here: admission supersedes
a `ready` job whose artifact is past its expiry, so that shape is routine and the job pass retires it.
One transaction locks the job, the upload and the artifact, requires the job to be `ready` with
`ready_until` equal to the artifact's expiry and the upload to be `published`, and moves the job and the
artifact to `expired` together. The unique key of the generation is free again, and the job becomes a
terminal job with a due marker. Anything else is counted as an anomaly and written nowhere.

**The job marker is the earliest time a revisit can change something.** A terminal job with a due marker has
every upload taken through the locked step and the protocol. When every upload is `deleted`, or when there
is none, the marker is cleared. Otherwise it points at the `cleanup_due_at` of a `deleting` or `unknown`
row, at that of an `allocated` row or else its upload deadline, or at the clock when that time is past. Evidence the
step can only leave as inconsistent is looked at once per recheck time instead, because no revisit changes it. The
marker is written only when it differs, so a settled job does not have its retention clock refreshed, and a
job with unproven or inconsistent evidence cannot crowd newer work out of a page.

**A second visitor reaches what no marker leads to.** The job pass reaches an upload row only through a
terminal job with a due marker. The attempts of a job that is not terminal, an interrupted deletion
included, and a terminal job that lost its marker while it still owns evidence are reached by the scan,
through the same locked step, protocol and settlement. Each listing of the scan names only the rows the
rule acts on in the state it lists, so a row leaves its listing after one visit and a page of rows no visit
can move cannot hold newer work back; the shapes the rule leaves are counted, not listed. Because the
settlement answers `gone` for a job without a marker, the scan first restores a due marker on such a job
with one conditional write, then takes the job pass. A store failure ends a scan as it ends a sweep. The
probes are read-only counts for the supervisor: the unproven rows of a clinic and the age of the oldest, a
`ready` job without a `ready` artifact, and the upload shapes the rule leaves as inconsistent.

**One store failure ends the store work of a visit.** A failing control call can hold a request for 30 s.
After one, the sweep reschedules that row and returns a report of counts.

**The purge is one narrow tenant-scoped call.** `packages/db` gains `purgeInvoicePdfEvidence(clinicId)` on
the dispatcher and nothing else. It validates the clinic id, runs in one transaction as `eyadex_dispatcher`
under the checks every dispatcher transaction already passes, sets `app.clinic_id` for that transaction
only, calls the function, clears the setting again before the commit and verifies that it is empty. It
returns no count, grants no table access, and leaves the other retention tasks as they are.

**Proposed closing checks, 2026-12-24.** The dispatcher accepts the same UUID text as `withTenant`, not a
new kind of tenant connection. Before the call it checks the value it set. After the call it checks the
clinic, both role names and both timeouts before clearing the clinic at session scope, then reads back
the empty setting before commit. A failed check rolls back the purge. A rollback restores the setting
from before the transaction, so the pool must start without a clinic. No failure starts a second call.

**Finishing a deletion and purging its evidence are different operations.** `finishDeletion` can finish
both rows together. The function of `0078` ages them separately: the artifact by `deleted_at`, the upload
by both `deleted_at` and `terminal_at`, and the terminal job by `updated_at`. Each clock must be strictly
more than seven days old. Each table has its own limit of 100. The upload waits for its artifact to go,
and the job for every upload and artifact to go, even when the last reference goes in that same call.
The job marker is not a purge condition. Writing it changes the job's clock.

## Consequences

- Objects of proven evidence are reclaimed within the sweep interval once their job is terminal or their
  artifact has expired; a ready artifact lives exactly its server-stamped 24 hours.
- Unproven rows arise only from a crashed worker or an ambiguous PUT. Each one keeps its row, and whatever
  object it may have left, until an operator reconciles it. That is why the storage backstop and the proof
  of conditional writes and of absence on the real backend remain pre-activation gates.
- A deletion costs two control calls when it succeeds, and one more when the object is already absent,
  because a miss on `HEAD` is confirmed against the bucket. A resumed deletion repeats them.
- `deleted` is terminal, so an object that reappears behind a `deleted` row would stay. Proven rows cannot
  produce one: their writer has stopped. The unproven rows that could are never deleted.
- An inconsistent link and a `ready` job without a `ready` artifact are counted and left alone, and a key
  that differs from the recomputed one sends nothing to the store. The ledger is repaired in one place
  only: a terminal job that lost its marker while it still owns evidence gets a due marker again, so the
  ordinary path reaches it.
- A job kept due by one attempt can still have a `deleted` sibling. The locked step locks that upload
  before its artifact even to answer `final`. The purge deletes the artifact first. If each waits for
  the other, PostgreSQL aborts one transaction. Let the failure reach the caller. A fresh purge checks
  eligibility again; a fresh step leaves the row as `final` or `missing`. Neither needs a store call.
- The clinic finder, the cursors, the time budget, the interval, the logging of the counts and the
  scheduling of the purge are P4b-3d.

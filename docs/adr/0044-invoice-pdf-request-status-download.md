# ADR-0044: Authenticated invoice PDF request, status and download (P5)

Status: proposed for disabled implementation and independent review; that implementation is merged
(2026-12-25). Nothing is activated, migrated or provisioned; `INVOICE_PDFS_ENABLED` stays `false`,
and the API reads nothing from storage while the switch is `false`.
Date: 2026-12-25
Related: ADR-0037 (bilingual server PDF), ADR-0038 (job ledger), ADR-0039 (worker renderer), ADR-0040 (artifact sealing),
ADR-0041 (job execution), ADR-0042 (expiry and cleanup), ADR-0043 (runtime supervision), PR #182
(the `pdf_unavailable` marker), issue #230 (automatic `HEAD` routes).
Plan: [P5 plan](../superpowers/plans/2026-12-25-p5-invoice-pdf-request-status-download.md).

## Context

The invoice PDF is produced today by a synchronous render inside the API request. The asynchronous
pipeline that replaces it is merged and disabled: admission, lease, sealed storage, publication,
expiry, cleanup and the worker runtime (ADR-0038 to ADR-0043). What it lacks is the part a clinic
member touches: asking for the current PDF, learning whether it is ready, and opening it.

The P4b-3 plan fixed the boundary: "P5 owns authenticated requests, status, download and UI. A ready
row grants no right to read a document", and "P5 reauthorizes every request and delivery in order and
rechecks current revisions on download". The ledger has no requester identity, and per-user
revocation during background work was left to a separately approved design.

P5 is Heavy: it decides who may read a patient document. Its plan was written by one model (Astra 6.3
High), challenged once by another (Gemini Neon High, in place of the disabled Fable 5.2 Medium), and revised on ten objections before any test or code. The objections, five of them blocking, and their resolutions are recorded in the plan, section 10.

## Decisions

### 1. Three routes around the existing URL

- `POST /v1/invoices/:id/pdf` requests the current PDF, with a required `Idempotency-Key` and the
  body `{}`. It answers 202 for `pending`, 200 otherwise.
- `GET /v1/invoices/:id/pdf/status` answers one of `pending`, `ready`, `request_required`, `failed` or `cancelled`, and nothing else. A ready job whose evidence is missing or inconsistent is not a status: it answers 503 `pdf_render_failed`.
- `GET /v1/invoices/:id/pdf` delivers the file, as it does today. While the pipeline is on it answers
  409 `pdf_pending` or `pdf_request_required` instead of bytes when there is no current file, and 503 `pdf_render_failed` when the current evidence is failed or inconsistent.

A request is separated from polling so that polling stays a read, and the old URL is kept so that
older clients keep working.

### 2. Off until every gate holds, and harmless while off

With the pipeline off, no P5 route touches the ledger tables, which production does not have yet. An authorized and well-formed call gets the existing 503 `unknown` answer whose only detail is the `pdf_unavailable` marker; a refusal that comes earlier in the guard order still wins. The synchronous `GET` behaves exactly as today while off.
The switch is read once at boot: absent, empty or literal `false` keeps the pipeline off, only the literal `true` enables it, and any other value fails boot. An API that is on without a worker on the same renderer revision fills every admission slot
for good, because a queued job has no expiry: the worker goes on first and comes off last.

### 3. Authorization is invoice-scoped and re-evaluated on every call

Status and download carry no requester identity. Each call repeats the ordered checks the request
uses: active user and the same membership, subscription, finance module, active role, invoice reach
by the strongest scope the member holds, and patient visibility. A member whose access is revoked is
refused at the next call, during the wait and before a download. Background work is clinic work: it
is not cancelled by a per-user revocation, and a second authorized member may open the same file.
Access is read again after every lock wait, and immediately before a status, an admission or bytes
are released.

### 4. Only the current generation is delivered

A download requires a job of the exact current generation (clinic, invoice, version, display
revision), one `ready` artifact, its `published` upload with equal attempt and fence, a recorded writer stop, a deterministic key, a positive key version, a byte length in range and an expiry strictly in the future. A ready job
alone is not enough: admission reuses a ready job without checking its artifact. Anything missing or
inconsistent fails closed and is never repaired by the reader.

### 5. A request never starts duplicate work

A repeated request reuses the current queued, running or unexpired ready work. An idempotency key scopes one intent to one member: the same key answers the present status without a new admission;
a different key or a different member still reuses the current work. A fresh request replaces
expired, failed, cancelled or stale work.

### 6. A download is a two-pass decision that ends before the bytes

The first pass classifies without row locks. The object is then read, authenticated and verified in
memory, bounded by size and time, with a reader identity that can only read. The second pass locks
patient, invoice, branch and clinic `FOR SHARE`, then job, upload and artifact, repeats the
authorization, and matches every fact of the first pass, the invoice number included. Only then is
one `invoice.pdf_opened` row written and committed, and only then do bytes leave. A change during
the read answers 412 or 409 and never the old file. No refusal writes an audit row.

### 7. Hint reads take no row lock

Status and the first download pass read plain MVCC statements. A poll of up to 600 calls a minute
per clinic must not queue behind, or block, a payment, an edit or a settings write, and neither read
delivers anything. Locks are reserved for the decision that releases bytes and for admission.

### 8. No port spans two modules with an SQL fragment

The access reader answers subscription activity with the database clock; patient visibility stays
on the patient reader; and on `own` scope the access is read once more after visibility. No statement
of one module is passed into another, and every tenant statement carries the trusted clinic.

### 9. Two typed errors, no metadata

`pdf_pending` and `pdf_request_required` are 409 codes with fixed bilingual messages and no details,
even when details are supplied. They tell no job, storage or timing fact. The marker `pdf_unavailable`
of PR #182 stays a detail of the 503 `unknown` answer.

### 10. `HEAD` never reaches a PDF handler

Fastify's `exposeHeadRoutes` defaults to `true`, which runs every `GET` handler for a `HEAD` request
and drops the body. For a download that would write an audit row for a document nobody received. The
P5 routes refuse `HEAD` with 404 before any guard. Other routes keep their behaviour and are tracked
by #230 (update of 2026-12-25: #230 is closed, the export download and the receipt PDF refuse `HEAD`
since #257, and the remaining routes are #259, whose fix #261 waits for the owner's decision on its
staging check).

### 11. No schema change

The ledger already binds upload, job, artifact, source identity and expiry, and clinic idempotency
keys already exist. P5 adds no migration, column, grant, secret ring or background cancellation. It
landed on 2026-12-25 as seven disabled pull requests, the download and the composition each split in
two: status #240, request #246, typed errors and the bounded reader #242, the download #253 and
#254, and the production composition #247 and #252.

## Consequences

- Merged code is not a delivered feature. Activation needs the gates of
  `docs/specs/invoice-pdf-storage-and-activation.md`, a request-to-download proof with synthetic data
  in an authorized environment, and separate owner decisions for storage, the production migrations
  and the switch.
- The web gets a contract, not a screen: request, status and download methods, two new error codes,
  and polling rules. Lovable builds the states after the API is fixed.
- Receipt PDFs are out of P5. Their seam stays as it is until the owner decides their scope.
- The mock adapter follows the server's reach rule for PDF only; its fall-through from a denied
  branch scope to `own` is recorded as a separate parity gap.
- Tests are written first by an independent author from the plan's acceptance matrix. The proofs
  that need a live worker, storage and sessions (P23 to P26 of the plan) cannot run in CI and stay
  open until an authorized environment exists.

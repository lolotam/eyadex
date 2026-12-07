# PDF ledger: owner decisions after design review

Recorded 2026-11-07 from Waleed's direct answers in the Eyadex manager thread.
Local record; not claimed committed, merged or deployed.

## D4 clarification — bounded current-version work

Owner's exact answer: «طابور محدود وأحدث نسخة عند الطلب (موصى به)».

Maintain the approved admission bounds of 100 overall and 10 per clinic. Coalesce
work to the latest invoice/render revision. Invoice mutations succeed when the
queue is full; missing current PDFs can be generated on a later authorized
request. Do not create an unbounded deferred-intent backlog or require rendering
every intermediate invoice version. Existing 2 active/2 waiting native limits
and transient-retry policy remain unchanged. Stale bytes are never a fallback.

## Local PostgreSQL validation authority

Owner's exact answer: «اعتمد التجربة المحلية المعزولة (موصى به)».

Permission covers implementing and testing the corrected PDF job schema against
one new disposable local PostgreSQL 18 container, using the existing cached
image, no network, no exposed ports, no persistent or host database volume,
synthetic data and explicit runtime-role isolation/concurrency tests. Retain
evidence and verify resource ownership before cleanup. It does not authorize a
shared/production migration, deployment, new remote resources or PDF activation.

The earlier proposed SQL is review material, not approved executable SQL. Resolve
its global-capacity/index design and current-source revision races before
claiming validation. Scope subsequent implementation separately; preserve the
existing native deadline, unavailable defaults, and all release HOLD gates.

References: the original worker decision cards in worktree `t3-0a318d85`, ledger
review packet in `t3-86da580d`, and manager technical review at
`F:/Dev/Temp/eyadex-pdf-ledger-review-86da580d/manager-review.md` plus
`manager-independent-addendum.md` in the same directory.

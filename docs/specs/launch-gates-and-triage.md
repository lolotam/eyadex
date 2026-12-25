# Launch gates, operations record and triage of open items

Status: prepared 2026-12-25 from the repository and GitHub only. No environment was read or
changed. "Recorded" means the repository says so. Nothing here closes an issue, lifts a hold or
changes a deployment setting; each disposition is a recommendation until the owner confirms it.
The acceptance checklists are in [launch-acceptance-checklists.md](launch-acceptance-checklists.md).

## 1. Operations record

### 1.1 Backups and restore

- The documented backup, before every migration: `pg_dump -U <owner> -Fc <db>` to a file, then
  `pg_dumpall --roles-only` beside it, then `pg_restore -l` to list the archive.
- Receipts in the repository: production 2026-10-06 and 2026-10-07 (before `0027` and `0029`, under
  `/root/backups/`), staging 2026-12-08 (before `0077`, under `/root/eyadex-backups/`). No
  production receipt is recorded after 2026-10-07, although the ledger is recorded as holding 71
  files on 2026-11-03.
- Not recorded anywhere: a restore drill (launch plan:103 and roadmap:165 are unchecked), a
  scheduled production backup command with its destination and retention (only "a daily Dokploy
  backup" is stated; "keeping 7" is written for staging only).
- Proposed restore drill, on an isolated database or host and never on production:
  1. Take a fresh dump and its roles file; record both sizes and the SHA of each.
  2. `pg_restore -l` the archive and keep the listing.
  3. Create an empty isolated database, restore with `pg_restore --no-owner --no-privileges`, then
     apply the roles file on the isolated cluster.
  4. Compare row counts of `clinics`, `patients`, `invoices`, `payments` and `audit_log` between
     the source and the restored copy, read-only on the source.
  5. Record the receipt: date, source, files, sizes, counts, who ran it. Destroy the copy.
- The medical keys runbook holds: a database backup is useless without the offline key copies of
  the same environment.

### 1.2 Monitoring

- What exists: the sanitising logger with a closed message catalogue and redaction; API liveness at
  `GET /v1/health` (no dependency is touched); worker readiness at `GET /health/ready`, which pings
  each pool and answers 503 when one is down; the outbox's `attempts`, `failed_at` and `last_error`
  columns; the worker's "failed" log events.
- What does not exist: no error tracker, metric or alert integration in code or configuration, and
  no document that defines "error monitoring" (roadmap:165). `LOG_LEVEL` is read by both processes;
  it is listed in `.env.example` (it was not when this record was prepared).
- Proposed minimum, each line the owner's decision: an external check of both hosts' health
  endpoints that alerts the owner; the worker's readiness read after every deploy and daily; a
  daily read-only count of outbox rows failed in the last 24 hours; and, only if wanted, an error
  tracker, which needs a tool and a secret.

### 1.3 Email and WhatsApp delivery

- What sends: clinic invitation mail (Resend, the clinic's own SMTP provider, or the platform
  fallback), platform team invitations, the clinic mail-provider test send, the pre-expiry reminder,
  and patient notifications by email and WhatsApp. Finance exports send nothing.
- Recorded: staging is designed to send real email through Resend; no real delivery of an email or
  a WhatsApp message is recorded as verified. The runbook's secrets table names no WhatsApp
  provider variable; it says so now and points to `.env.example`, which names them. No staging
  deployment of a provider is recorded. The WhatsApp journey step needs a second phone
  held by the owner.
- Proof procedure on staging, synthetic recipients only: create a synthetic clinic and receive the
  first-admin mail (runbook §9 item 4); run the clinic's mail-provider test send; schedule and
  receive one appointment reminder; send one WhatsApp message with the second phone. Record event
  ids, providers and statuses only; never a message body or a phone number.

- Inside an API or worker container, any `node` command that loads the application passes
  `--conditions=eyadex-runtime`, as the image `CMD`, the `start` scripts and CI do. Without it
  `@eyadex/invoice-pdf` resolves to its TypeScript sources, which the image does not carry, and the
  process fails with `ERR_MODULE_NOT_FOUND` (#236, note 1). The runbook's one such command,
  `node --conditions=eyadex-runtime dist/bootstrap-platform-account.js`, passes it.

### 1.4 Deployment record

For each environment and each deploy record: the `main` SHA, the time, the three services, and the
image digests where they are pinned (API and worker images are pinned by digest; the web image uses
a floating tag).

## 2. Release gates

### 2.1 Before every merge

From `docs/delivery-pipeline.md`: the tier's tests and independent review are done; CI is green
(`verify`, `db`, `api-image`, `worker-image`, `pdf-reproduction` and both Socket checks; CodeRabbit
is skipped while its billing problem lasts); no P0 or P1 is open; every deferred P2 or P3 has a
linked issue; the PR is mergeable. Verify the checks immediately before the merge.

### 2.2 Before launch (the go/no-go list)

- [ ] Every planned slice is merged and the deployed SHA is recorded per environment.
- [ ] CI is green on the launch SHA; the smoke test passes on both hosts.
- [ ] The staging manual pass and the clinic cycle are recorded.
- [ ] The F3 receipt is complete, or every open condition carries an explicit owner decision.
- [ ] R9 was checked on real closings, or the owner accepts it as still open.
- [ ] The medical catch-up check returned zero rows on both environments.
- [ ] A backup receipt is younger than the last migration; one restore drill is recorded.
- [ ] The monitoring minimum is chosen and on.
- [ ] Real email delivery is recorded on staging; WhatsApp is recorded or accepted as unproven.
- [ ] Invoice PDFs: `INVOICE_PDFS_ENABLED=false` is a valid launch state; activation is a separate
      owner decision with its own gates (`invoice-pdf-storage-and-activation.md`).
- [ ] Every disposition of section 3 is confirmed by the owner.
- [ ] A rollback line is written for each service.

### 2.3 Rollback lines

- Code: redeploy the previous image, or revert through a normal pull request. Published history on
  `main` is never rewritten.
- Staging: the `staging` branch may be moved back with `--force-with-lease` for a rollback
  (ADR-0021).
- Database: forward-only. A restore happens only from a verified dump, under the owner's decision
  and the plan of `production-migration-lock-plan.md`.

### 2.4 Launch receipt template

```
Launch receipt — <date>
SHA: <main sha> · PRs since <previous launch sha>: <numbers>
Deployments: web <…> · api <digest or sha> · worker <digest or sha> · time per environment
Tests: CI run <id> · smoke <n>/<n> · staging pass <where recorded>
Backups: <receipt date and size> · restore drill <receipt>
Rollback: web <…> · api <…> · worker <…> · database <forward-only / dump of …>
Limits: <what was not executed, and the standing restriction that kept it unexecuted>
Explicit acceptance decisions: <who, when, what>
```

## 3. Triage of open items

Each row was read against `main` on 2026-12-25. Nothing is closed without the owner.

| Item       | What it is                                                                     | On `main` today                                                                                                                                                                                                                                                                         | Recommended disposition                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| #97        | The `invoice.edited` audit snapshot cannot show which line changed             | Still true: the snapshot carries totals, `lineCount` and `discounts`; no product decision is recorded                                                                                                                                                                                   | Owner decides: accept, or schedule a small slice with a sanitized per-line diff. Not a launch blocker.                                     |
| #106       | F3 design: open review items                                                   | Settled in code except the stored-day release                                                                                                                                                                                                                                           | Keep it for that release alone, or move that part to a new issue and close the rest with the owner's yes.                                  |
| #117       | F2 web: lower review findings                                                  | Still true: the void dialog has no cancel path while busy; one subtitle on every tab; the closing history shows the note text where the spec says "note present"; a closing without cash movement prints a reversed range; one test file has 305 lines. Four items were not re-checked. | One small web slice before launch; accept the rest.                                                                                        |
| #129       | Migration documentation and a probabilistic privacy assertion                  | All three still true                                                                                                                                                                                                                                                                    | One Light PR: the stale sentence, a deterministic assertion, and the test-only import from `apps/worker` into a contracts spec.            |
| #172       | Draft: the `pdf_pending` error contract                                        | Superseded by pull request C1 of P5                                                                                                                                                                                                                                                     | Close when C1 merges.                                                                                                                      |
| #183       | `lovable` → `main`: Card 1b and a payments print feature                       | Five unresolved MEDIUM threads: a print can carry new filters over old rows; a nested scroll container is missed                                                                                                                                                                        | Fix the print findings with tests, review on the current base, merge with a merge commit, then fast-forward `lovable`.                     |
| #185       | Payments print of every filtered row                                           | Stalled at planning; a HIGH thread: with more than 20 matches the document omits rows                                                                                                                                                                                                   | Out of the launch plan and overlapping #183: close unmerged, or re-plan from `main` after launch.                                          |
| #186       | AI invoice explanation (documents only, 1,429 lines)                           | AI is out of launch scope. The two "secret detected" threads were checked on 2026-12-25: the flagged lines hold a synthetic test token and commit ids; no key-like string is in the diff.                                                                                               | Close, or keep as a parked plan that needs its own specification and owner decisions.                                                      |
| #188       | CI: split the database gate into shards                                        | Draft and in conflict with `main`; its value stands (the `db` job takes about 22 minutes)                                                                                                                                                                                               | Redo from the current `main` after launch; close the stale PR.                                                                             |
| #193       | Receipt PDF action: a stale answer when `memberId` is null (mock adapter, LOW) | Not re-validated                                                                                                                                                                                                                                                                        | Fold into the web card that follows P5.                                                                                                    |
| #194       | `CLAUDE.md` omits `packages/invoice-pdf`, with four related notes              | All still true                                                                                                                                                                                                                                                                          | A Light docs PR for the two lists; the four notes get an issue each or a line in the PDF plan.                                             |
| #197       | Production window for migrations `0077` and `0078`                             | The lock-window plan merged in #231; the window stays on hold                                                                                                                                                                                                                           | Owner's yes only, after P5 and the other activation gates are proven.                                                                      |
| #198       | Portable PDF ledger proofs                                                     | PR #233; the Windows run is open                                                                                                                                                                                                                                                        | Merge; record a Windows run when a Windows machine is available.                                                                           |
| #211       | API `pdfLogoFile`: a failing `mkdtemp` escapes as a raw error                  | Still true: `mkdtemp` runs before the `try`; the worker's copy is guarded                                                                                                                                                                                                               | One small Medium PR with its unit case, before PDF activation.                                                                             |
| #229       | No HTTP test runs the receipt PDF route with its default binding               | Filed 2026-12-24                                                                                                                                                                                                                                                                        | With the receipt PDF decision.                                                                                                             |
| #230       | Fastify answers `HEAD` on every `GET` route by running its handler             | Filed 2026-12-24; P5 refuses `HEAD` on its own routes only                                                                                                                                                                                                                              | Decide: a global refusal in its own reviewed PR, or route by route. Until then an export download can be audited without a delivered file. |
| roadmap:18 | "Agent integrations (MCP)", deferred until the backend exists                  | Undefined since 2026-10-02; no specification, ADR or issue names it                                                                                                                                                                                                                     | The owner defines it, or the line is dropped.                                                                                              |

## 4. Out of launch scope (unchanged)

F4 and the insurance gate, public pages and the landing-page builder, specialty sections and AI
(`roadmap.md:170`). Finance exclusions: packages, doctor commission, government e-invoicing,
double-entry ledger, inventory and the dental chart.

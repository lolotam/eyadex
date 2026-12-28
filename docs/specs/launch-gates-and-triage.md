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
- Recorded once: a restore drill, on 2026-12-25, on synthetic data and a local cluster only
  ([receipt](backup-restore-and-migration-rehearsal.md)). Launch plan:103 and roadmap:165 stay
  unchecked until the production dump itself has been restored.
- Still not recorded: a scheduled production backup command with its destination and retention
  (only "a daily Dokploy backup" is stated; "keeping 7" is written for staging only).
- Proposed restore drill, on an isolated database or host and never on production:
  1. Take a fresh dump and its roles file; record both sizes and the SHA of each.
  2. `pg_restore -l` the archive and keep the listing.
  3. Initialise the isolated cluster under a superuser name that is not among the roles; apply
     the roles file there (`psql --single-transaction -v ON_ERROR_STOP=1 -f`); create an empty
     database owned by the migration owner and restore with `pg_restore --exit-on-error`, keeping
     owners and privileges. `--no-owner --no-privileges` restores the rows without any grant:
     right for counting, wrong for a copy that anything runs on.
  4. Compare row counts of `clinics`, `patients`, `invoices`, `payments` and `audit_log` between
     the source and the restored copy, read-only on the source.
  5. Run `db/sql/0022_revoke_temporary.sql` on the copy as its owner: a dump of one database does
     not carry that database-level revoke, and `db/tests/temporary-objects.sql` fails on the copy
     until it runs.
  6. Record the receipt: date, source, files, sizes, counts, who ran it. Destroy the copy.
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
- [ ] A backup receipt is younger than the last migration; one restore drill of a production dump is recorded (the local one of 2026-12-25 is not).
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

Each row was read against `main` on 2026-12-25: a first time at about 00:20 UTC (PR #234), and again at about 15:38 UTC, when this table was rewritten. A row says when its code was last read. Nothing is closed without the owner.

### 3.1 Closed since the first reading

| Item | What closed it                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------- |
| #129 | #238 (01:24 UTC): the diagnoses privacy evidence is deterministic, with one documentation sentence                        |
| #194 | #235 (00:57 UTC): the two `CLAUDE.md` lists name `packages/invoice-pdf`. The four review notes moved to #236.             |
| #211 | #237 (01:21 UTC): a failed `mkdtemp` of the API logo file is mapped to `pdf_render_failed`                                |
| #229 | #241 (03:56 UTC): an HTTP test opens the receipt PDF route with its default binding                                       |
| #230 | #257 (12:06 UTC): the export download and the receipt PDF refuse `HEAD` before any guard. The nine other routes are #259. |
| #239 | #243 (03:57 UTC): the research image's downloads are retried                                                              |
| #244 | #249 (10:15 UTC): every download of the research image is bounded and retried                                             |
| #248 | #256 (11:33 UTC): three comparisons of the PDF ledger catalogue are pinned; the fourth is equivalent                      |
| #250 | #260 (13:10 UTC): the total retry time of the research image's downloads is capped                                        |
| #251 | #258 (13:10 UTC): the four P3 notes of the PR C2 review, with tests                                                       |
| #264 | #266 (merged on 2026-12-25): the expiry order spec seeds its eight tied bundles one row at a time                         |

### 3.2 Open items

| Item        | What it is                                                                                                | On `main` at 15:38 UTC                                                                                                                                                                                                                                                                                                                          | Recommended disposition                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #97         | The `invoice.edited` audit snapshot cannot show which line changed                                        | Open. Its code was not read again.                                                                                                                                                                                                                                                                                                              | Owner decides: accept, or schedule a small slice with a sanitized per-line diff. Not a launch blocker.                                                                  |
| #106        | F3 design: open review items                                                                              | Open. The stored-day release is still not on `main`: its reserved SQL numbers were later used by the PDF ledger (`docs/specs/launch-acceptance-checklists.md` §1.3).                                                                                                                                                                            | Keep it for that release alone, or move that part to a new issue and close the rest with the owner's yes.                                                               |
| #117        | F2 web: lower review findings from PRs 110 and 116                                                        | Open. Web code, so it also waits for the `lovable` settlement. Its five findings were not read again.                                                                                                                                                                                                                                           | One small web slice before launch; accept the rest.                                                                                                                     |
| #172        | Draft pull request: the `pdf_pending` error contract                                                      | Superseded: #242 (P5 PR C1, merged 04:05 UTC) carries the typed `pdf_pending` code and its two messages (`packages/contracts/src/common.ts`).                                                                                                                                                                                                   | The owner closes the draft.                                                                                                                                             |
| #183        | `lovable` → `main`: Card 1b and a payments print feature                                                  | Open, not a draft, mergeable. Two trial merges against `main` have no conflict and pass the web gates (`docs/specs/lovable-settlement-plan.md`). Its five open threads are all on the checkpoint `90683a1e`, the payments print, which must not merge unchanged (owner, 2026-11-14); MergePilot found nothing on the Card 1b commit `f8c6dbfb`. | Way A of the plan: merge Card 1b on its own, bring `lovable` to `main` plus the checkpoint, then finish the print on `lovable` and merge. The owner's yes on each step. |
| #185        | Payments print of every filtered row                                                                      | Open, not a draft. It holds the corrected print's spec, plan and a page collector that nothing calls yet. Its review holds a `HIGH` finding: with more than 20 matches the document omits every other page.                                                                                                                                     | Carry its spec, plan and collector into the print slice on `lovable`, then close it unmerged (the owner's call).                                                        |
| #186        | AI invoice explanation (documents only, 1,429 lines)                                                      | Open, not a draft. AI is out of launch scope.                                                                                                                                                                                                                                                                                                   | Close, or keep as a parked plan that needs its own specification and owner decisions.                                                                                   |
| #188        | CI: split the database gate into shards                                                                   | Open draft, in conflict with `main`. On 2026-12-25 the `db` job took 16.8 to 29.9 minutes in 40 green runs, and three runs were cancelled at 30 minutes. #263 moved the limit to 45; #265's own run then took 31 minutes.                                                                                                                       | Redo from the current `main` after launch; close the stale draft.                                                                                                       |
| #193        | Receipt PDF action: a stale answer when `memberId` is null (mock adapter, LOW)                            | Open. It is a card of the web brief `.lovable/plan/pdf-cards-after-the-settlement-web-only-2026-12-25.md`, and the receipt PDF decision paper names it (`docs/specs/receipt-pdf-options.ar.md`, #268).                                                                                                                                          | With that brief, after the `lovable` settlement.                                                                                                                        |
| #197        | Production window for migrations `0077` and `0078`                                                        | Open. The lock-window plan merged in #231. The two files are applied on staging only (`docs/specs/production-migration-lock-plan.md`); the window stays on hold.                                                                                                                                                                                | Owner's yes only, after the other activation gates are proven.                                                                                                          |
| #198        | Portable PDF ledger proofs                                                                                | #233 merged (01:11 UTC). #265 (14:57 UTC) lets the suite be rerun on one container, with an eleven-check self-test. The run on Windows is open.                                                                                                                                                                                                 | Run the suite once on a Windows machine and record it; then close.                                                                                                      |
| #236        | Four deferred notes of the #174 review about `packages/invoice-pdf`                                       | Notes 3 and 4 were closed by #255 and note 2 by #262. Note 1 is open: `types` and `default` point at `src/`, which the image does not carry, and the images and the workflows pass `--conditions=eyadex-runtime`. (the last bullet of §1.3 in this document, PR #267.)                                                                          | Owner decides: publish `types` and `import` to `dist`, or keep the condition documented as it is now.                                                                   |
| #259        | Nine other `GET` routes ran their handler on `HEAD`                                                       | The fix is #261 (a global refusal, ADR-0045): its independent review says `merge` in both rounds, its checks are green, and it is ready. It waits for the owner's decision on the staging check.                                                                                                                                                | The owner decides, then #261 merges.                                                                                                                                    |
| receipt PDF | F2-Q14 decided a server PDF for the receipt; only its model, template, audited route and web button exist | The route answers 503 `pdf_unavailable`: no renderer is bound, and there is no worker pipeline, ledger or storage. The paper with three options is `docs/specs/receipt-pdf-options.ar.md` (#268).                                                                                                                                               | Owner chooses: keep it off until the invoice is live (recommended), a synchronous render, or the invoice's pipeline; and says whether a refund needs a PDF.             |
| roadmap:18  | "Agent integrations (MCP)", deferred until the backend exists                                             | Undefined since 2026-10-02; no specification, ADR or issue names it. Not read again.                                                                                                                                                                                                                                                            | The owner defines it, or the line is dropped.                                                                                                                           |

## 4. Out of launch scope (unchanged)

F4 and the insurance gate, public pages and the landing-page builder, specialty sections and AI
(`roadmap.md:170`). Finance exclusions: packages, doctor commission, government e-invoicing,
double-entry ledger, inventory and the dental chart.

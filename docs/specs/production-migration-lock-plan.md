# Production migrations: the lock window plan

**Status: plan only.** This document grants no permission to touch production. Two separate owner approvals are needed: one for this plan, one for each execution. The first instance is migrations `0077_invoice_pdf_ledger.sql` and `0078_invoice_pdf_retention_clock.sql` (issue #197), which the invoice PDF track needs before any activation.

## 1. Why a plan is needed

`db/migrate.sh` applies every pending file, each one with its ledger row in a single transaction, through plain libpq environment variables. Application startup never runs it. Two things make a production run different from staging:

- A migration that changes an existing table takes strong locks on it. While it waits for them, every new query on that table waits behind it.
- The runner stops at the first error and records nothing for a file that failed, so an interrupted run leaves the database exactly as it was. That is safe only if the operator knows it, checks it and does not improvise.

The rule in `.claude/skills/eyadex-delivery-loop/SKILL.md` stays: back up first, run read-only pre-checks, then `--status`, `--dry-run`, apply, `--status`, then the `db/tests` files.

## 2. What a migration does to live tables

Measure, never assume. PostgreSQL 18.7 was measured locally on 2026-12-24 with a 3,000,000-row, 469 MB table and a second session reading it:

| Statement                                               | Lock it needs            | Measured            | Readers blocked                  | Writers blocked     |
| ------------------------------------------------------- | ------------------------ | ------------------- | -------------------------------- | ------------------- |
| `ADD COLUMN … NOT NULL DEFAULT <constant> CHECK (…)`    | `ACCESS EXCLUSIVE`       | 1.7 ms              | Yes, from the grant until commit | Yes                 |
| `ADD CONSTRAINT … NOT VALID` then `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | 0.3 ms, then a scan | No                               | No (only other DDL) |
| `CREATE TRIGGER … FOR EACH ROW`                         | `SHARE ROW EXCLUSIVE`    | 0.6 ms              | No                               | Yes, until commit   |
| `GRANT` / `REVOKE` on a table                           | none that a reader holds | immediate           | No                               | No                  |

Three consequences drive the plan:

1. The locks are held until the file's transaction commits, so the whole file is the lock window, not one statement.
2. The wait for the lock is the real risk: one long transaction on the table is enough. `lock_timeout` bounds the wait, and with it the stall of the queries queued behind.
3. A scan-backed statement would extend the window with the size of the table. Check the file for `VALIDATE`, `NOT VALID`, an index creation without `CONCURRENTLY` or a default that is not a constant.

## 3. The instance: `0077` and `0078`

Applied on staging only. Neither is edited again; their checksums are in the staging ledger.

| File                                   | Touches existing data? | Lock window                                                                                                                                                                                                           | What else it does                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0077_invoice_pdf_ledger.sql`          | Yes                    | `clinics`, `branches`, `patients`: three `ACCESS EXCLUSIVE` grants (one `ADD COLUMN … DEFAULT 1 CHECK` each), then three `SHARE ROW EXCLUSIVE` grants (one trigger each). No scan: the column has a constant default. | Three new tables with forced row-level security and their indexes; the private `invoice_pdf_capacity` row and its definer trigger; guard functions and triggers on the new tables; a role-safety block that creates or checks the `NOLOGIN` role `eyadex_pdf_capacity`; replaces each runtime role's table-level `UPDATE` on the three tables by a column list that excludes `pdf_display_revision`. |
| `0078_invoice_pdf_retention_clock.sql` | No                     | Only the three PDF tables, which are empty                                                                                                                                                                            | Creates or checks the `NOLOGIN` role `eyadex_pdf_retention`, its policy, `purge_invoice_pdf_evidence()` owned by that role and executable by `eyadex_dispatcher` only, and the clock and lifecycle triggers on the PDF tables.                                                                                                                                                                       |

Compatibility of the running code: the application at `main` does not write `pdf_display_revision` (the trigger sets it), and the column-level grants keep every column it updates today. The worker is registered with `INVOICE_PDFS_ENABLED=false` and touches none of the new objects. So the migration may run before or after any release that keeps the switch off.

Order is fixed: `0077` before `0078`. The runner refuses an out-of-order pending file (`OUT OF ORDER`), and nothing skips ahead.

## 4. Roles in the plan

| Role                                            | Does                                                                                                            | Never does                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Owner (Walid)                                   | Approves the plan; approves each execution after seeing the rehearsal numbers; decides after an aborted attempt | —                                                                                     |
| Operator (the session that holds server access) | Runs the rehearsal, the backup, the restore drill and, after approval, the window; records the receipt          | Applies anything without the second approval; edits an applied file; runs DDL by hand |
| Manager                                         | Keeps this plan, the issue and the receipt template; records the outcome in the handoff                         | Lifts a hold by inference                                                             |

## 5. Budgets

Set them on the migration connection only, through the environment the runner already reads:

```sh
export PGOPTIONS='-c lock_timeout=5s -c statement_timeout=<rehearsal ceiling> -c idle_in_transaction_session_timeout=60s'
```

- `lock_timeout=5s` is the value the staging runbook already uses (`docs/specs/staging-runbook.md` §3b). Keep it: it bounds the stall of every query queued behind the migration to five seconds per attempt.
- `statement_timeout` is ten times the slowest rehearsal time of one file, capped at 300 s. A file that needs longer than that is a reason to stop and re-plan, not to wait.
- Measured on these two files ([rehearsal receipt](backup-restore-and-migration-rehearsal.md), section 4): the formula gives 0.66 s to 1.15 s (0.7 s and 1.2 s rounded up in the runs), below `lock_timeout`, so a blocked run ends on `statement_timeout` first. `TODO(spec)`: the owner chooses between keeping the formula, reading section 6 step 4 as "aborts on either timeout", and a floor above `lock_timeout`.
- The budgets are effective for every connection the runner opens, because `psql` passes `PGOPTIONS` to the server. The one command that creates the ledger table sets its own `PGOPTIONS` and is not covered; on production the ledger already exists.

## 6. Rehearsal (before asking for the execution approval)

1. Initialise an isolated cluster on an isolated host, never on the one the applications use, under a superuser name that is not among the roles of the roles file (section 7, step 2): the file carries the source's bootstrap superuser, and on a cluster of the same name its statement fails. Apply the roles file there in one transaction (`psql --single-transaction -v ON_ERROR_STOP=1 -f`). It carries the four runtime roles, which then need not be created by hand, and the `NOLOGIN` roles that own functions. Create an empty database owned by the migration owner and restore the latest production dump into it with `pg_restore --exit-on-error`, owners and privileges kept. Run `db/sql/0022_revoke_temporary.sql` on the copy as its owner (section 7, step 6) ([rehearsal receipt](backup-restore-and-migration-rehearsal.md), section 6).
2. Run the file set of the release SHA, exported with `git archive <sha> db` so the scripts keep LF line endings.
3. Measure each file three times, each on a fresh copy with the two PDF roles absent: total duration, and the longest wait for a lock from the log line `canceling statement due to lock timeout` or `pg_locks`. The runner prints no time per file: time its one `psql --single-transaction -f` call per file, not the whole command, which opens more than two hundred connections.
4. Repeat once with a reader and a writer transaction held open on `patients` when the run starts: the run must abort on `lock_timeout`, `--status` must still list both files as pending, and a second run after the holder ends must succeed. Start the holder sessions before the budgets are exported, with `PGOPTIONS` unset, and keep them open past the runner's own checks (4 to 8 s here). A holder that only sleeps and carries the budgets is cut by `statement_timeout` when the budget is shorter than its wait; it is then gone before the run reaches `patients`, and the run passes.
5. Run every `db/tests/*.sql` afterwards on the copy, after `db/sql/0022_revoke_temporary.sql` (section 7, step 6) has run on it, and keep the line `RLS isolation tests: all passed (PDF ledger probes included)`.
6. Record the numbers in the receipt (section 11). If any file is slower than its budget, stop: the plan goes back to the owner with the numbers.

## 7. Backup and restore receipt

Taken in the window, before anything is applied, and kept outside the repository:

1. `pg_dump -Fc` of the application database, to a file on the server's backup volume.
2. `pg_dumpall --roles-only`, for the roles and their passwords.
3. `pg_restore --list` on the dump: the command must succeed and the entry count goes into the receipt.
4. Size and `sha256` of both files into the receipt.
5. **Restore drill:** restore the dump into an empty isolated database and compare the row counts of `clinics`, `patients`, `invoices`, `payments` and `audit_log` with the source, read with `SELECT count(*)`. Equal counts are the receipt. Without this step there is no verified backup, and the window does not start.
6. A dump of one database carries neither the roles nor the database-level revoke of `db/sql/0022`. After any restore, run `db/sql/0022_revoke_temporary.sql` on the copy as its owner before an application or the tests use it. The copy's ledger still lists `0022`, so `--status` does not show it; `db/tests/temporary-objects.sql` does.

## 8. The window

Preconditions, all of them, the day before:

- [ ] Staging has run the same two files from the same release SHA cleanly: `--status` shows none pending and the isolation tests printed the "PDF ledger probes included" line.
- [ ] The rehearsal (section 6) is recorded and the owner has approved the execution with those numbers in view.
- [ ] `INVOICE_PDFS_ENABLED=false` on staging and production, and no release in the window changes it.
- [ ] The quiet window is agreed in Kuwait time. Automatic deployment from `main` stays paused for it: nobody merges, and no build or deployment is running.
- [ ] The release SHA and the checksums of the two files are written in the receipt.

Steps:

1. Confirm no merge is in flight and no deployment is running.
2. Read `pg_stat_activity` for transactions older than a few seconds on the application database. Any: wait or come back, do not terminate.
3. Backup and restore drill (section 7).
4. `sh db/migrate.sh --status`: exactly `0077` and `0078` pending, nothing `CHANGED`.
5. `sh db/migrate.sh --dry-run`.
6. Export the budgets (section 5), then `sh db/migrate.sh`. Note the start and end time to the second.
7. `sh db/migrate.sh --status`: none pending.
8. Run `db/tests/*.sql` with `psql -v ON_ERROR_STOP=1 -q -f`. They roll back; keep the "PDF ledger probes included" line.
9. Read-only verification of the result (the behaviour itself is proved on a disposable database by `db/tests/pdf-ledger-ci.sh`, never on production):
   - `pdf_display_revision` exists on `clinics`, `branches` and `patients` with its trigger enabled, and `has_column_privilege('eyadex_app', 'patients', 'pdf_display_revision', 'UPDATE')` is false.
   - `has_table_privilege('eyadex_app', 'invoice_pdf_jobs', 'DELETE')` is false for the three PDF tables; `purge_invoice_pdf_evidence()` is executable by `eyadex_dispatcher` only.
   - `eyadex_pdf_capacity` and `eyadex_pdf_retention` are `NOLOGIN`, not superuser, without `BYPASSRLS`, and members of nothing.
10. The anonymous smoke test of the two production hosts passes.
11. Re-enable deployment from `main`. Complete the receipt and post it in issue #197 and the handoff.

## 9. Aborted or interrupted: stop, look, decide

A `lock_timeout` or `statement_timeout` aborts the file's transaction. Nothing of that file stays, its ledger row is not written, and the files before it stay applied.

1. Stop. Do not rerun at once and do not raise a budget.
2. `sh db/migrate.sh --status`: the aborted file is still pending, earlier files applied, nothing `CHANGED`.
3. Find the holder from the server log and `pg_stat_activity`. If it is application traffic, the window was not quiet.
4. The owner decides with the operator: retry later in a quieter window with the same budgets, or re-plan.
5. After any interruption, repeat step 4 and step 5 of section 8 before another apply.

## 10. Rollback

The baseline is forward-only (`CLAUDE.md` §5.1). Three cases:

| Situation                                        | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both files applied and the switch stays off      | Nothing to undo. The ledger is empty and unused; the next release runs as before.                                                                                                                                                                                                                                                                                                                                                                       |
| A defect is found in an applied file             | A new reviewed file fixes it forward. Never edit the applied file.                                                                                                                                                                                                                                                                                                                                                                                      |
| The database must return to its pre-window state | Only in the window itself, with writes blocked: stop the three applications, restore the dump from section 7 with owners and privileges into a fresh empty database owned by the migration owner (`pg_restore --exit-on-error`), run `db/sql/0022_revoke_temporary.sql` on it (section 7, step 6), verify with the counts, start the applications. After the window this costs every write since, so it is the owner's decision and is recorded as one. |

Objects, keys and evidence are never removed by hand in a rollback.

## 11. Receipt template

```
Production migration receipt
Date (UTC): …  Operator: …  Owner approval (plan / execution): …
Release SHA: …  Files: 0077 …  0078 …  Checksums: … …
Window (Kuwait time): …  Deployment from main paused: yes / no
Backup: pg_dump path … size … sha256 …  roles path … sha256 …  pg_restore --list entries …
Restore drill: clinics … patients … invoices … payments … audit_log …  (source = restored)
Rehearsal: 0077 best/median/worst … s, 0078 … s, lock waits …  budgets: lock_timeout 5s, statement_timeout … s
--status before: …   --dry-run: …   apply start … end …   --status after: …
db/tests: … files passed, "PDF ledger probes included" printed: yes / no
Verification (section 8, step 9): …   Smoke test: … / …
Outcome: applied / aborted at file … (reason) / rolled back (owner decision of …)
```

## 12. Later migrations

The same plan applies to every file that changes an existing table. For each new file, add a row to section 3 with the locks it takes and the statement that was measured, and repeat the rehearsal on a fresh dump. A file that needs a scan of a large table is planned on its own: `NOT VALID` plus `VALIDATE CONSTRAINT` in a separate transaction, or `CREATE INDEX CONCURRENTLY` outside the single-transaction rule, each with its own approval.

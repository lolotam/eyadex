# Backup, restore and migration rehearsal: receipt of 2026-12-25

Status: run by the manager thread on its own machine, on synthetic data, on 2026-12-25 between
17:00 and 17:30 UTC. No environment was read or changed: not staging, not production, no Dokploy
service. This receipt records what the steps of the
[operations record](launch-gates-and-triage.md) section 1.1 and of the
[lock plan](production-migration-lock-plan.md) do when they are run, and what those two documents
miss. It is not the rehearsal that lock plan section 6 asks for: that one runs on the latest
production dump on the operator's host, and it is still not recorded. Nothing here approves a plan,
an execution or a rule; the one open choice is marked `TODO(spec)`.

## 1. Source, file set and isolated cluster

| Item          | What it was                                                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source        | A local PostgreSQL 18.7, database `eyadex_drill`: the baseline through `0076`, then one synthetic clinic with 2,000 patients, 4,000 invoices, 4,000 payments and 100,000 `audit_log` rows (51 MB), with the four statements of `db/maintenance` run on it as on a live environment.     |
| First run     | The same steps on a smaller source (40 patients, 60 invoices, 240 audit rows, 13 MB). Its numbers stand beside the second run's where both exist.                                                                                                                                       |
| File set      | `git archive 99288515 db`: `0077_invoice_pdf_ledger.sql` sha256 `f8f5c422…ac2d7c6` and `0078_invoice_pdf_retention_clock.sql` `04d319c1…10d53d53`.                                                                                                                                      |
| Isolated host | A second local cluster from a fresh `initdb` (bootstrap superuser `isoboot`), default durability (`fsync`, `synchronous_commit` and `full_page_writes` on), `log_lock_waits=on` and `deadlock_timeout=1ms`, so that every wait of 1 ms or more is in its server log.                    |
| Roles file    | `pg_dumpall --roles-only` of the source: 19 roles. Two are the PDF roles, which production does not have before the window; they exist there only because other local databases had applied `0077` and `0078`, so they were dropped on the isolated cluster and the files created them. |

## 2. Backup (lock plan section 7)

| Step                          | Result                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `pg_dump -Fc`                 | Exit 0 in 0.60 s; 6,437,146 bytes; sha256 `5f6b6709…c2938619` (first run: 440,103 bytes).              |
| `pg_dumpall --roles-only`     | Exit 0 in 0.04 s; 3,896 bytes; sha256 `a5ceb211…8812c6a`. Written under `umask 077` and never printed. |
| `pg_restore --list`           | Exit 0; 894 entries.                                                                                   |
| The five counts on the source | `clinics` 1, `patients` 2,000, `invoices` 4,000, `payments` 4,000, `audit_log` 100,000.                |

## 3. Restore drill (operations record section 1.1)

Two restores of the dump into empty databases of the isolated cluster:

| Restore                   | Command                                                   | Result                                                                                                                                    |
| ------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| (a) The count drill       | `pg_restore --no-owner --no-privileges` as `eyadex_owner` | Exit 0 in 1.61 s. The five counts, the two money sums, the ledger (71 rows), RLS on 50 of 62 tables and the 81 policies equal the source. |
| (b) Owners and privileges | `pg_restore --exit-on-error` as `eyadex_owner`            | Exit 0 in 3.17 s. The same, and every grant and every owner equal the source.                                                             |

On (a) the readings that differ are all about access: `eyadex_app` could read 0 tables against 52
on the source, and all 29 `SECURITY DEFINER` functions belonged to `eyadex_owner` instead of their
`NOLOGIN` roles. On (b) exactly one reading differed: `has_database_privilege('eyadex_app',
<database>, 'TEMPORARY')` was true (section 6, gap 3).

## 4. Migration rehearsal (lock plan section 6)

Each run on a fresh copy of restore (b), with `lock_timeout=5s`, `--status` showing exactly the two
files pending and nothing `CHANGED`, and `--dry-run` naming them. After every clean run `--status`
showed 73 applied and none pending.

| Runs                          | `0077`                    | `0078`                | A reader as `eyadex_app`   | Whole command    |
| ----------------------------- | ------------------------- | --------------------- | -------------------------- | ---------------- |
| Clean, source of this receipt | 0.059, 0.115, 0.068 s     | 0.030, 0.066, 0.027 s | waited 24.9, 64.0, 31.4 ms | 5.5, 7.5, 12.8 s |
| Clean, first source           | 0.060 to 0.066 s (4 runs) | 0.023 to 0.029 s      | waited 23.8 to 40.5 ms     | 4.3 to 4.5 s     |

- A file's time is wall-clock around the runner's one `psql --single-transaction -f` call, so it
  includes a start-up and a connection (25 to 55 ms on this machine while it was busy).
- The whole command is not the lock window. Measured with a counting wrapper: the apply opens 224
  `psql` connections, two of which are the files; `--status` opens 76 and `--dry-run` 222.
- No clean run logged a wait of the migration itself; the waits in the server log are the reader's,
  behind it.

Blocked runs (section 6 step 4): a reader (`BEGIN; SELECT … FROM patients`) and a writer
(`BEGIN; UPDATE patients …`) held open when the run started; both were read holding `patients`
when it started and were alive after it ended.

| Budgets                                                     | The run ended on                               | Its file call | The queued reader waited | `--status` after      | Second run, holders ended            |
| ----------------------------------------------------------- | ---------------------------------------------- | ------------- | ------------------------ | --------------------- | ------------------------------------ |
| `statement_timeout` 1.2 s, section 5's formula (10 × 0.115) | `canceling statement due to statement timeout` | 1.23 s        | 1,194 ms                 | 71 applied, 2 pending | Exit 0: 0.067 s, 0.033 s; 73 applied |
| `statement_timeout` 300 s, the cap (first source)           | `canceling statement due to lock timeout`      | 5.02 s        | 4,999 ms                 | 71 applied, 2 pending | Exit 0: 0.058 s, 0.024 s; 73 applied |
| `statement_timeout` 0.7 s, the formula (first source)       | `canceling statement due to statement timeout` | 0.72 s        | 682 ms                   | 71 applied, 2 pending | Exit 0: 0.065 s, 0.027 s; 73 applied |

In each one the server log shows the run waiting for `AccessExclusiveLock` on `patients`, and no
file call for `0078`. Section 9 step 5 (`--status`, then `--dry-run`) was repeated before the
second run.

## 5. After the window (section 6 step 5 and section 8 steps 8 and 9)

- Section 8 step 9, on the migrated copy: every reading held. `pdf_display_revision` is on
  `clinics`, `branches` and `patients` with its trigger enabled and no `UPDATE` for `eyadex_app`;
  `invoice_pdf_jobs`, `invoice_pdf_artifacts` and `invoice_pdf_upload_attempts` have forced RLS
  and no `DELETE` for `eyadex_app`; `purge_invoice_pdf_evidence()` is executable by
  `eyadex_dispatcher` alone; both PDF roles are `NOLOGIN`, not superuser, without `BYPASSRLS` and
  members of nothing.
- `db/tests/*.sql` with `psql -v ON_ERROR_STOP=1 -q -f`: 29 of 30 passed. `temporary-objects.sql`
  failed because the copy is a restored one (gap 3). `RLS isolation tests: all passed (PDF ledger
probes included)` was printed. `sh db/tests/migrate-runner.sh`: all passed.
- The tests left nothing: 116 readings taken before and after are identical (every table count,
  every sequence, a content hash of each of six tables, objects, functions, triggers, policies,
  grants, roles).
- The four `db/tests/*.sh` backfill scripts and `pdf-ledger-ci.sh` were not run here. CI ran them
  green on this file set (main run 51813388902).

## 6. Rollback copy (section 10) and what the documents miss

The pre-window dump restored again, with owners and privileges, into an empty database of the
cluster that had just been migrated: exit 0 in 1.94 s; no PDF table and no `pdf_display_revision`;
`--status` 71 applied and 2 pending, so the window can be run again on that copy.

1. **The roles file carries the source's bootstrap superuser.** On a cluster initialised under the
   same name, `eyadex_owner`, its first statement fails (`role "eyadex_owner" already exists`)
   and, in one transaction, no role is created. Initialise the isolated cluster under a name that
   is not among the roles.
2. **`--no-owner --no-privileges` is for the count drill only** (section 3, restore a). The lock
   plan's rehearsal and a rollback need a restore with owners and privileges, so every role of the
   roles file must exist on the cluster first.
3. **A dump of one database carries neither the roles nor database-level privileges.** `db/sql/0022`
   revokes `TEMPORARY` on the database from `PUBLIC` and the four runtime roles (`CLAUDE.md`
   section 5; ADR-0038 says the same of cloned databases). Every restored copy had it back while
   its ledger still listed `0022`, so `--status` shows nothing. After any restore, run
   `db/sql/0022_revoke_temporary.sql` on the copy as its owner before an application or the tests
   use it. `temporary-objects.sql` failed on each copy here until that file ran, and passed after
   it; the 30 files then passed on the rollback copy.
4. **Section 5's formula and section 6 step 4 do not meet for these two files.** Ten times the
   slowest file (0.7 s on the first source, 1.15 s here) is below `lock_timeout`, so a blocked run
   ends on `statement timeout`, not on the lock timeout that step 4 names. The outcome is the
   same, and the stall is shorter. `TODO(spec)`: keep the formula and word step 4 as "aborts on
   either timeout", or give `statement_timeout` a floor above `lock_timeout`.
5. **The holder sessions start before the budgets are exported, with `PGOPTIONS` unset.** With the
   budgets in their environment their `pg_sleep` is cut by `statement_timeout`, they are gone
   before the run reaches `patients`, and the run passes. Seen once here; the same steps with the
   holders outside the budgets gave the table in section 4.

Two tests depend on the live database: `finance.sql` needs its fixture ids and slug to be free, and
`medical-release.sql` passed only after `db/maintenance/medical-release-catch-up.sql` had run on
the source (18 keys added against 13 expected before it), as its header says it must.

## 7. Limits

Synthetic rows of one clinic, on one machine, with local disk and loopback connections: the times
are floors and say nothing about the production host. A restore of the production dump, with its
real size and its roles, remains to be run and recorded. The scripts of this rehearsal were not
committed; its steps are the ones in the two documents, plus gaps 1, 3 and 5.

# Backup, restore and migration rehearsal: receipt of 2026-12-25

Status: run by the manager thread on its own machine, on synthetic data, on 2026-12-25 between
16:57 and 17:53 UTC. No environment was read or changed: not staging, not production, no Dokploy
service. This receipt records what the steps of the
[operations record](launch-gates-and-triage.md) section 1.1 and of the
[lock plan](production-migration-lock-plan.md) do when they are run, and what those two documents
miss. It is not the rehearsal that lock plan section 6 asks for: that one runs on the latest
production dump on the operator's host, and it is still not recorded. Nothing here approves a plan,
an execution or a rule; the one open choice is marked `TODO(spec)`.

## 1. Source, file set and isolated cluster

| Item          | What it was                                                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source        | A local PostgreSQL 18.7, database `eyadex_drill`: the baseline through `0076`, then one synthetic clinic with 2,000 patients, 4,000 invoices, 4,000 payments and 100,000 `audit_log` rows (51 MB), with the four files of `db/maintenance` run on it as on a live environment.          |
| First run     | The same steps on a smaller source (40 patients, 60 invoices, 240 audit rows, 13 MB). Its numbers stand beside the second run's where both exist. Its server log was not kept.                                                                                                          |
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

Two restores of the dump into empty databases of the isolated cluster, both with `--exit-on-error`
and as `eyadex_owner`:

| Restore                   | Command                                  | Result                                                                                                                                    |
| ------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| (a) The count drill       | `pg_restore --no-owner --no-privileges`  | Exit 0 in 1.61 s. The five counts, the two money sums, the ledger (71 rows), RLS on 50 of 62 tables and the 81 policies equal the source. |
| (b) Owners and privileges | `pg_restore`, owners and privileges kept | Exit 0 in 3.17 s. The same, and the grants and owners that the comparison reads equal the source.                                         |

The comparison reads five privileges on `patients` and one on `schema_migrations`, the number of
tables `eyadex_app` may read (52), the owner of `patients`, of `audit_log` and of
`finance_check_patient()`, and how many `SECURITY DEFINER` functions belong to a role other than
`eyadex_owner` (29). It does not read every grant.

On (a) the readings that differ are all about access: `eyadex_app` could read 0 tables against 52
on the source, and all 29 `SECURITY DEFINER` functions belonged to `eyadex_owner` instead of their
`NOLOGIN` roles. On (b) only the database line differed. Read again on restore (a), restore (b)
and the migrated copy cloned from (b), `TEMPORARY` was back for all four runtime roles and for
`PUBLIC` (section 6, gap 3).

## 4. Migration rehearsal (lock plan section 6)

Each run on a fresh copy of restore (b), with `lock_timeout=5s`, `--status` showing exactly the two
files pending and nothing `CHANGED`, and `--dry-run` naming them; after each clean run `--status`
showed 73 applied and none pending.

| Runs                                                                                                                | `0077`                              | `0078`                              | A reader as `eyadex_app`                        | Whole command             |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------- | ----------------------------------------------- | ------------------------- |
| This source, the files creating the two PDF roles (5 runs)                                                          | 0.059, 0.071, 0.090, 0.064, 0.056 s | 0.030, 0.029, 0.033, 0.025, 0.024 s | waited 24.9, 43.4, 50.0, 30.2, 25.3 ms          | 5.5, 5.4, 6.2, 4.9, 5.1 s |
| This source, the roles already on the cluster (2 runs, then the window run again on the rollback copy of section 6) | 0.115, 0.068, 0.065 s               | 0.066, 0.027, 0.025 s               | waited 64.0 and 31.4 ms (not read on the third) | 7.5, 12.8, 5.8 s          |
| First source (4 runs; the reader's time is the sampler's, the server log was not kept)                              | 0.060 to 0.066 s                    | 0.023 to 0.029 s                    | waited 24.7 to 41.3 ms                          | 4.3 to 4.5 s              |

- A file's time is wall-clock around the runner's one `psql --single-transaction -f` call per file,
  so it includes a start-up and a connection: 16 to 28 ms in nine probes taken at 17:49 UTC, median
  18 ms.
- The whole command is not the lock window. The apply opens 224 `psql` connections, two of which
  apply a file; `--status` opens 76 and `--dry-run` 222. In the blocked runs 4 to 8 s passed between
  the start of the command and the first statement of `0077`.
- None of this source's clean runs logged a wait of the migration itself for a lock; the waits its
  server log shows are the reader's, behind it.

Blocked runs (lock plan section 6 step 4): a reader (`BEGIN; SELECT … FROM patients`) and a writer
(`BEGIN; UPDATE patients …`), each holding `patients` for 40 s, both read holding it when the run
started and alive after the run ended.

| Budgets                                                                                  | The run ended on                               | Its file call | The queued reader waited | `--status` after      | Second run, holders ended            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------- | ------------------------ | --------------------- | ------------------------------------ |
| `statement_timeout` 1.2 s, the formula of lock plan section 5 (10 × 0.115 s, rounded up) | `canceling statement due to statement timeout` | 1.23 s        | 1,194 ms                 | 71 applied, 2 pending | Exit 0: 0.067 s, 0.033 s; 73 applied |
| `statement_timeout` 300 s, the cap (first source)                                        | `canceling statement due to lock timeout`      | 5.02 s        | 4,999 ms                 | 71 applied, 2 pending | Exit 0: 0.058 s, 0.024 s; 73 applied |
| `statement_timeout` 0.7 s, the formula (first source)                                    | `canceling statement due to statement timeout` | 0.72 s        | 682 ms                   | 71 applied, 2 pending | Exit 0: 0.065 s, 0.027 s; 73 applied |

In each one the server log shows the run waiting for `AccessExclusiveLock` on `patients`, and no
file call for `0078`. Lock plan section 9 step 5 (`--status`, then `--dry-run`) was repeated before
the second run.

## 5. After the window (lock plan section 6 step 5 and section 8 steps 8 and 9)

- Section 8 step 9, on the migrated copy: every reading held. `pdf_display_revision` is on
  `clinics`, `branches` and `patients` with its trigger enabled and no `UPDATE` for `eyadex_app`;
  `invoice_pdf_jobs`, `invoice_pdf_artifacts` and `invoice_pdf_upload_attempts` have forced RLS
  and no `DELETE` for `eyadex_app`; `purge_invoice_pdf_evidence()` is executable by
  `eyadex_dispatcher` alone among the four runtime roles and `PUBLIC` (its owner
  `eyadex_pdf_retention` and the cluster's superusers hold it too); both PDF roles are `NOLOGIN`,
  not superuser, without `BYPASSRLS` and members of nothing.
- `db/tests/*.sql` with `psql -v ON_ERROR_STOP=1 -q -f`: 29 of 30 passed. `temporary-objects.sql`
  failed because the copy is a restored one (gap 3). `RLS isolation tests: all passed (PDF ledger
probes included)` was printed. `sh db/tests/migrate-runner.sh`: all passed.
- The tests left nothing: 116 readings taken before and after are identical (every table count,
  every sequence, a content hash of each of six tables, objects, functions, triggers, policies,
  grants, roles).
- Of the `.sh` files of `db/tests`, `migrate-runner.sh` alone ran here. The four backfill scripts,
  `pdf-ledger-ci.sh` and `pdf-ledger-ci-kit.sh` did not; CI ran them green on this file set (main
  run 51813388902).

## 6. Rollback copy (lock plan section 10) and what the documents miss

The pre-window dump restored again, with owners and privileges, into an empty database of the
cluster that had just been migrated: exit 0 in 2.33 s; no PDF table and no table with
`pdf_display_revision`; the readings equal the source's except the database line; `--status` 71
applied and 2 pending. `temporary-objects.sql` failed there; after `db/sql/0022_revoke_temporary.sql`
ran on the copy all 30 files passed, with the PDF ledger probes skipped, that copy being at `0076`.
The window was then run again on that copy, the two PDF roles being already on the cluster: `0077`
0.065 s, `0078` 0.025 s, the command 5.8 s; `--status` 73 applied; the 14 readings of section 8
step 9 identical to those of the window's copy; all 30 files passed, with
`RLS isolation tests: all passed (PDF ledger probes included)`.

1. **The roles file carries the source's bootstrap superuser.** On a cluster initialised under the
   same name, `eyadex_owner`, the statement that creates it fails (`role "eyadex_owner" already
exists`; line 40 here, the thirteenth role of the file). Applied in one transaction with
   `ON_ERROR_STOP=1`, as it should be, nothing is applied. Initialise the isolated cluster under a
   name that is not among the roles.
2. **`--no-owner --no-privileges` is for the count drill only** (section 3, restore a). The lock
   plan's rehearsal and a rollback need a restore with owners and privileges, so every role of the
   roles file must exist on the cluster first.
3. **A dump of one database carries neither the roles nor database-level privileges.** `db/sql/0022`
   revokes `TEMPORARY` on the database from `PUBLIC` and the four runtime roles (`CLAUDE.md`
   section 5; ADR-0038 says the same of cloned databases). Every restored database had it back
   while its ledger still listed `0022`, so `--status` shows nothing. After any restore, run
   `db/sql/0022_revoke_temporary.sql` on the copy as its owner before an application or the tests
   use it. `temporary-objects.sql` failed on each of the three restored databases it was run on
   before that file ran: the migrated copy of section 5, where it was left failing; the rollback
   copy; and a copy migrated from a restored one. After the file ran on the last two it passed,
   and all 30 files passed there.
4. **Lock plan section 5's formula and its section 6 step 4 do not meet for these two files.** Ten
   times the slowest file is 0.66 s on the first source and 1.15 s here (0.7 s and 1.2 s rounded
   up), below `lock_timeout`, so a blocked run ends on `statement timeout`, not on the lock
   timeout that step 4 names. The outcome is the same, and the stall is shorter. `TODO(spec)`:
   keep the formula and word step 4 as "aborts on either timeout", or give `statement_timeout` a
   floor above `lock_timeout`.
5. **A holder that only sleeps starts before the budgets are exported.** With the budgets in its
   environment its `pg_sleep` is cut by `statement_timeout`, it is gone before the run reaches
   `patients`, and the run passes. Seen once here (a `pg_sleep(40)` holder under a
   `statement_timeout` of 0.7 s); with the holders started outside the budgets the runs gave the
   table in section 4.

For the real rehearsal, four things its steps do not say:

- The runner prints no time per file. Time its one `psql --single-transaction -f` call per file, as
  a wrapper on `PATH` did here, never the whole command.
- A clean run writes no `lock timeout` line. To read waits of a millisecond or more, set
  `log_lock_waits=on` and `deadlock_timeout=1ms` on the isolated cluster and run a reader as
  `eyadex_app` while the files apply.
- The holders stay open past the runner's own checks: 4 to 8 s passed here before the first
  statement of `0077`.
- Before each clean measurement drop the migrated copy and the two PDF roles, so that every run
  takes the path production takes. In the first two sets only the first run created the roles and
  the later ones found them; four later runs dropped both before each apply (section 4), and
  neither path's times stand out.

The restore with owners ran here as `eyadex_owner`, which the roles file makes a superuser. If
production's owner is not one, `pg_restore` has to run as the isolated cluster's superuser: a
question for the operator, not checked here.

Two tests depend on the live database: `finance.sql` needs its fixture ids and slug to be free, and
`medical-release.sql` passed only after `db/maintenance/medical-release-catch-up.sql` had run on
the source (18 keys added against 13 expected before it), as its header says it must.

## 7. Limits

Synthetic rows of one clinic, on one machine, with local disk and loopback connections: the times
are floors and say nothing about the production host. A restore of the production dump, with its
real size and its roles, remains to be run and recorded. The scripts and logs of this rehearsal
were not committed; its steps are the ones now in the two documents.

# Launch acceptance checklists (F3, medical catch-up, clinic cycle)

Status: prepared 2026-12-25 from the repository and GitHub only. No environment was read or changed
to write it. Every "recorded" statement below is what the repository says; a live state may differ.
These checklists close nothing by themselves: each item names who acts and what evidence closes it.
The gates, the operations record and the triage of open items are in
[launch-gates-and-triage.md](launch-gates-and-triage.md).

Sources: `docs/superpowers/plans/2026-11-03-production-launch.md` ("the launch plan"),
`docs/specs/finance-f3-reports-design.md` ("the F3 spec"), `docs/specs/staging-runbook.md`,
`roadmap.md` lines 135–168, `docs/handoff-eyadex-phase-b-orchestration.md`.

## 1. F3 finance reports: final launch acceptance

The implementation is merged (API #126, exports #128/#136/#138, report screens #141–#148). The F3
spec says: "implementation merged; final launch acceptance open … implementation completion does not
imply production acceptance."

### 1.1 Open conditions

| #   | Condition (launch plan)                                          | Who          | Recorded on 2026-12-25                                                                                                                                                | Closes with                                                       |
| --- | ---------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | R9 cash closings on real rows (plan:38, roadmap:167)             | Owner        | Open until the first production clinic has real closings. No staging data, no permission grant and no closing edit may be used to finish it.                          | The read-only check of 1.2, recorded in the F3 receipt.           |
| 2   | Months, boundaries, timezones and scopes (plan:40)               | Owner        | The isolated role and month tests were accepted on 2026-11-03 (plan:42). The code side is open: the stored-day release of F3 spec §8 never shipped (1.3).             | An owner decision on the stored-day release, then its review.     |
| 3   | Tax trial on R3 and R4 (plan:44)                                 | Orchestrator | Suspended by the plan's own wording: it needs a staging platform session with TOTP (recorded unavailable) and an atomic means the supported path does not have (1.4). | Both prerequisites, then the trial of 1.5.                        |
| 4   | Screen, CSV and XLSX compared with the trial's numbers (plan:45) | Owner        | Not run; depends on 3.                                                                                                                                                | The comparison table of 1.5.                                      |
| 5   | Unauthorized and revoked-while-waiting export (plan:45)          | Orchestrator | Not recorded on staging. The design-side negatives are pinned by local tests only (F3 spec:457–459).                                                                  | Statuses recorded on staging with an existing account.            |
| 6   | Disposition of "the owner-expanded data gaps" (roadmap:163)      | Owner        | The phrase is defined nowhere in the repository; its only source is the owner handoff of 2026-11-13, which is not in the repository.                                  | A written list and a disposition for each gap.                    |
| 7   | Final F3 receipt (roadmap:163)                                   | Orchestrator | No template or filled receipt exists; a draft is named outside the repository.                                                                                        | The receipt of 1.6, complete or naming every condition left open. |

Pending inputs of the launch plan (plan:110–118), verbatim in meaning:

| Input                                          | Needed for                      | Recorded state                  |
| ---------------------------------------------- | ------------------------------- | ------------------------------- |
| A staging platform session with TOTP           | The tax trial                   | Unavailable at the last handoff |
| An existing production account and read limits | The production permission check | Not named or handed over        |
| A final production export session              | The last CSV/XLSX acceptance    | Deferred to the end, not waived |

### 1.2 R9 read-only check (when real closings exist)

As an authorized clinic member, read only; record no patient data and no note text.

1. `GET /v1/finance-reports/cash-closings` answers 200 with one row per saved closing.
2. Each row carries the business day, the branch, the expected, counted and signed difference
   amounts, the closing member's name or `null`, and `notePresent`; the note text itself is never
   returned. The method totals (`cash_closings.method_totals`) are never read.
3. The totals equal the response's own `expectedMinor`, `countedMinor` and `differenceMinor`.
4. The day cell links to the closing page only for a caller who may open that closing.

### 1.3 The stored-day release, which is not on `main`

- F3 spec §8 reserves three files for it: the platform totals re-created on the stored business day,
  the contract step (`NOT NULL` on `invoices.business_date` and
  `payment_allocations.business_date`, with their indexes), and the report functions and the balance
  view re-created on the stored days. The three ship in one PR and are applied together, after the
  writers are live and both backfills are verified.
- None of them exists in `db/sql`. The reserved numbers `0076`–`0078` were later used by the PDF
  ledger, and `0074`'s header still says that `0071`–`0073` are reserved for this release. The release
  therefore needs new numbers.
- Until it ships, the report functions and `finance_invoice_balances` read the invoice day as
  `issued_at` in the clinic's **current** timezone, R2's credit column reads `created_at`, and
  `finance_monthly_totals` converts `received_at`/`refunded_at` the same way. R1, R2 and the platform
  totals agree only for a clinic whose timezone has not changed.
- The two backfills exist (`db/maintenance/invoice-business-date-backfill.sql`,
  `allocation-business-date-backfill.sql`); whether they ran on staging or production is not recorded.
- Decision needed from the owner: ship it as its own slice before launch (three forward-only files
  under new numbers, two backfills, one lock-window plan per
  `production-migration-lock-plan.md`), or launch with the limitation written down and forbid a
  timezone change for a clinic that has finance rows.

### 1.4 Why the tax trial is suspended

The trial sets the clinic tax rate (`clinics.tax_rate_bp`) to 500 and must prove that nobody else
moved it meanwhile. The launch plan requires "an atomic means in the supported path": a
revision/ETag compare-and-swap tied to the trial's write, or an exclusive lock on every settings
writer for the whole trial. A fresh read alone does not prove ownership of the value.

- Only the platform sets the rate: `PATCH /v1/platform/clinics/:id/finance` with
  `{ taxRateBp }` (integer 0–10000), platform staff only. The clinic side reads it.
- That route carries no revision and no `Idempotency-Key`, and locks the clinic row for its own
  transaction only (`platform-clinic-changes.ts`).
- So the trial stays suspended until a separately reviewed change adds the protection. It is a
  Medium slice: a contract field, one use case and tests, with no migration.

### 1.5 Tax trial procedure (once 1.4 is satisfied)

1. Record the staging SHAs (API, web) and read the clinic's `taxRateBp`: it must be 0.
2. Platform staff set `taxRateBp` to 500 through the supported route, holding the trial's revision
   or lock. One platform audit row (`clinic.finance_changed`) is written per change; record its id.
3. The clinic issues trial invoices while the rate is 500. An invoice takes the clinic rate at issue
   time, so invoices issued earlier keep tax 0. Cover: a line with a line discount, an invoice-level
   discount, a free line, a line with a provider and a line without one.
4. Expected numbers (owner decision F3-Q3 a): per row, the billed amount is the sum of
   `line_total_minor`, net of both discounts; one report-level tax line; rows plus tax equal the sum
   of `total_minor` over the non-void issued invoices of that day. Per line, the tax is 5% of the net
   line total, rounded half up.
5. Compare R3 and R4 on screen, in CSV (major units with the currency exponent's decimals, plus a
   `currency` column) and in XLSX (same columns; amounts as typed text) with the computed numbers.
6. Restore `taxRateBp` to 0 conditionally, in a `finally` path. A final read must show 0. Any
   conflict or failed cleanup keeps the trial open; nothing is left at 500 silently.
7. Unauthorized: a role without `report_analytics` is refused. Revoked while an export waits: the
   export is refused. Record statuses and counts only.

### 1.6 F3 receipt template

```
F3 acceptance receipt — <environment> — <date>
API <sha> · web <sha> · deployed <time>
| Condition | Scenario | Expected | Actual | Evidence | State |
| 1 R9 real rows | … | … | … | counts only | passed / open / decided |
…
Limits: <what was not executed, and the standing restriction that kept it unexecuted>
Explicit acceptance decisions: <who, when, what>
```

## 2. Medical release catch-up and ICD-10-CM

`db/maintenance/medical-release-catch-up.sql` is not a migration: `db/migrate.sh` never runs it. It
gives the system roles of a clinic created between applying `0050` and deploying the release code the
medical keys of that release. It is idempotent and writes no ledger row, so "it ran" can only be read
as "no system role is missing a release key". Run it after the release deploy and before the platform
switches `medical` on for any clinic. No record says it ran on staging or production
(roadmap:106 and 164 are unchecked).

1. Check first, read-only, as the migration owner. The owner must be a superuser: under forced RLS a
   runtime role sees zero rows and would read as "nothing missing".

   ```sql
   SELECT rolname, rolsuper FROM pg_roles WHERE rolname = current_user;  -- expect rolsuper = t
   SELECT r.clinic_id, r.system_key, p.key AS missing_key
   FROM (VALUES ('clinic_admin','view:visits:clinic'), ('clinic_admin','view:medicines:clinic'),
                ('clinic_admin','update:medicines:clinic'), ('doctor','view:visits:own'),
                ('doctor','create:visits:own'), ('doctor','view:medical:own'),
                ('doctor','update:medical:own'), ('doctor','view:medicines:clinic'),
                ('receptionist','view:visits:branch')) AS release (system_key, key)
   JOIN roles r ON r.system_key = release.system_key
     AND (r.system_key <> 'clinic_admin' OR r.is_locked)
   JOIN permissions p ON p.key = release.key
   WHERE NOT EXISTS (
     SELECT 1 FROM role_permissions held JOIN permissions q ON q.id = held.permission_id
     WHERE held.clinic_id = r.clinic_id AND held.role_id = r.id
       AND q.action = p.action AND q.resource = p.resource);
   ```

   Zero rows: nothing to catch up (already applied, or never needed; the two cannot be told apart).
   One or more rows per clinic, role and key: the script has not taken effect there.

2. If rows came back, run it once per environment as the migration owner:
   `psql -1 -v ON_ERROR_STOP=1 -f db/maintenance/medical-release-catch-up.sql`, then repeat the
   check: zero rows.
3. ICD-10-CM is one global table, `icd10_codes`. The repository records 98,403 rows on staging and on
   production on 2026-11-03. The count proves presence, not content. A read-only companion:
   `SELECT release, count(*) AS codes, count(*) FILTER (WHERE billable) AS billable FROM icd10_codes
GROUP BY release;` (the code's release constant is `FY2027`).
4. CI proves the statement on every run: `db/tests/medical-release-backfill.sh` in the `db` job. It
   exercises a clinic that predates `0050`; the catch-up's own case is covered by a byte comparison
   with `0050`'s statement.
5. Evidence to record: the role check's row count, the script's exit status, the ICD-10 counts.
   Never a patient row.

## 3. Clinic cycle on staging (the manual pass)

Preconditions (`staging-runbook.md` §0): the slice is merged, CI is green on that `main` SHA, the
Dokploy connector points at the expected server, and staging holds synthetic data only.

1. Smoke, anonymous GETs only:
   `sh docker/smoke-test.sh staging-app.eyadex.com staging-platform.eyadex.com` (31 checks in the
   default mode; non-zero on any failure).
2. The runbook's manual pass (§9): platform sign-in with TOTP enrolment and the clinic list; the
   platform cookies are named `__Secure-eyadex-staging-platform.*`; the clinic host shows the
   "wrong host" page linking to the staging platform; create a synthetic clinic and receive the
   first-admin mail from `Eyadex Staging`; accept it and sign in with
   `__Secure-eyadex-staging-clinic.*` cookies; production still answers the smoke test.
3. The full cycle with synthetic data (launch plan:94): booking, arrival, a visit with a note, an
   invoice, a payment, a refund, a cash closing, the reports with CSV, XLSX and PDF.
4. The denial cases (launch plan:95): another clinic, another branch, a role without the permission,
   a permission revoked mid-flow, and no patient data anywhere in the platform area.
5. The browser matrix (`CLAUDE.md` §2.1): Arabic and English at 1440 px and 390 px, for the clinic
   admin, the doctor, the receptionist, a branch-scoped custom role and one role without the
   permission; the platform staff on the platform host; print where a screen prints.
6. Record each step's result. The two journey scripts of 2026-10-12
   (`docs/journeys/2026-10-12-clinic-admin-journey-staging.md`,
   `2026-10-12-doctor-journey-staging.md`) end with an unfilled report template: fill them, or point
   the launch receipt at where the results are kept.
7. Every slice keeps its own staging check before it merges
   (`.claude/skills/eyadex-delivery-loop/SKILL.md`, step 4); docs-only and test-only PRs skip it.

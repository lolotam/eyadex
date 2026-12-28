# Invoice PDF ledger isolation (P3a)

PR #177 implements the database boundary in [ADR-0038](../adr/0038-bounded-pdf-job-ledger.md).
This fix round covers ISO-01, runtime grants and release documentation. It changes no migration,
runtime binding, storage operation or API contract.

## Acceptance criteria

1. On baseline 0076 the rollback suite runs every non-PDF check and explicitly reports the
   skipped PDF probes. Once 0077 creates the ledger, the suite must include the PDF probes.
   Missing ledger relations on a migrated database must fail the run.
2. With the global count at 100 and locked, the suite still completes without taking that lock.
   A separate deferred over-capacity commit must fail. No fixture survives the suite.
3. With the application role, each clinic sees its own jobs, uploads and artifacts only.
   No clinic context returns zero rows. Updates targeting the other clinic affect zero rows.
   Changing clinic identity and direct deletion must both fail with insufficient privilege.
4. Each cross-clinic insert must have a successful same-clinic control. Use an unused generation,
   attempt and artifact slot. A hidden parent can fail an invoker trigger before the policy check.
   Only the corresponding parent error or insufficient privilege is acceptable. Invalid keys,
   expired leases, uniqueness errors and missing required fields cannot serve as controls.
5. Platform, authentication and dispatcher logins have no direct write grants on those tables.
   Verify the target table's permission error and the absence of effective column write grants.

## Delivery

The [implementation plan](../superpowers/plans/2026-12-20-pdf-ledger-isolation.md) covers
validation and the release boundary. Applying 0077–0078 to production is a separate operation.

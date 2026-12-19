-- All clinic isolation probes share one transaction; included files are not standalone tests.
-- Split by responsibility so each maintained source stays below 300 lines.
\set ON_ERROR_STOP on
BEGIN;
-- Some isolated fixtures apply the SQL files directly without schema_migrations.
-- A recorded migration or any ledger table requires the full probes, even on a damaged schema.
SELECT to_regclass('public.schema_migrations') IS NOT NULL AS has_history \gset
\set pdf_recorded false
\if :has_history
SELECT EXISTS (SELECT 1 FROM public.schema_migrations WHERE filename IN
  ('0077_invoice_pdf_ledger.sql','0078_invoice_pdf_retention_clock.sql')) AS pdf_recorded \gset
\endif
SELECT :'pdf_recorded'::boolean OR to_regclass('public.invoice_pdf_jobs') IS NOT NULL
  OR to_regclass('public.invoice_pdf_upload_attempts') IS NOT NULL
  OR to_regclass('public.invoice_pdf_artifacts') IS NOT NULL
  OR to_regclass('public.invoice_pdf_capacity') IS NOT NULL AS has_pdf_ledger \gset
\ir rls-isolation/seed.sql
\if :has_pdf_ledger
-- Rollback-only fixtures must never lock or consume committed admission capacity.
SET CONSTRAINTS invoice_pdf_capacity_change DEFERRED;
\ir rls-isolation/pdf-seed.sql
\endif
\ir rls-isolation/clinic-reads.sql
\ir rls-isolation/cross-clinic-writes.sql
\if :has_pdf_ledger
\ir rls-isolation/pdf-reads.sql
\ir rls-isolation/pdf-writes.sql
\ir rls-isolation/pdf-mutations.sql
\endif
\ir rls-isolation/finance-writes.sql
\ir rls-isolation/mutations.sql
\ir rls-isolation/platform.sql
ROLLBACK;
\if :has_pdf_ledger
\echo 'RLS isolation tests: all passed (PDF ledger probes included)'
\else
\echo 'RLS isolation tests: all passed (PDF ledger probes SKIPPED: 0077/0078 not applied)'
\endif

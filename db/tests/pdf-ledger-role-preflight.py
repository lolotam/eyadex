"""Explicitly opted-in, isolated-cluster role reuse negatives; never a production probe."""
import functools
import importlib.util
import os
from pathlib import Path
import sys

if os.environ.get('PDF_PROOF_ROLE_PREFLIGHT') != '1':
    raise SystemExit('PDF_PROOF_ROLE_PREFLIGHT=1 requires an isolated disposable cluster')
# No bytecode cache: a run refused for a missing target leaves nothing behind, not even a __pycache__.
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('proof', Path(__file__).with_name('pdf-ledger-proof.py'))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
base_db = 'eyadex_pdf_role_preflight'
sql_dir = Path(__file__).resolve().parents[1] / 'sql'
# CREATE DATABASE is a server-level statement: it is the one statement sent outside every proof database,
# through the baseline connection as before, instead of re-pointing the shared module at another database.
p.run('CREATE DATABASE ' + base_db, 'eyadex_owner', database='eyadex')
run = functools.partial(p.run, database=base_db)
safe = 'NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION'


def role_cases(role, migration):
    source = (sql_dir / migration).read_text(encoding='utf-8')
    cases = [(f'ALTER ROLE {role} {flag}', f'ALTER ROLE {role} {safe}')
             for flag in ['LOGIN','SUPERUSER','BYPASSRLS','CREATEDB','CREATEROLE','REPLICATION']]
    cases += [(f'GRANT {role} TO eyadex_app', f'REVOKE {role} FROM eyadex_app'),
              (f'GRANT eyadex_app TO {role}', f'REVOKE eyadex_app FROM {role}')]
    for setup, restore in cases:
        run(setup, 'eyadex_owner')
        try:
            result = run('BEGIN;\n' + source + '\nROLLBACK;', 'eyadex_owner', False)
            assert 'pdf_private_role_unsafe: ' + role in result.stderr, result.stderr
        finally:
            run(restore, 'eyadex_owner')
    # Safe pre-existing roles must remain usable by the real migration.
    run(source, 'eyadex_owner')


try:
    for migration in sorted(sql_dir.glob('*.sql')):
        if int(migration.name[:4]) < 77:
            run(migration.read_text(encoding='utf-8'), 'eyadex_owner')
    before_pdf = run(p.isolation_sql(), 'eyadex_owner')
    assert 'RLS isolation tests: all passed (PDF ledger probes SKIPPED:' in before_pdf.stdout, before_pdf.stdout
    branch_contact = Path(__file__).with_name('branch-contact.sql').read_text(encoding='utf-8')
    run(branch_contact, 'eyadex_owner')
    role_cases('eyadex_pdf_capacity', '0077_invoice_pdf_ledger.sql')
    run(branch_contact, 'eyadex_owner')
    role_cases('eyadex_pdf_retention', '0078_invoice_pdf_retention_clock.sql')
    print('PASS: 16 unsafe role configurations rejected; safe existing roles accepted')
finally:
    p.evidence('role-preflight.json')

"""Synthetic local-only proof. Every runtime statement uses a real login connection."""
import concurrent.futures
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid

# The proofs insert rows and run the isolation SQL, so nothing about where they run is guessed: the caller
# names a container, a database and an output directory, and `pdf` in the database name keeps the proofs
# off the shared baseline database the other suites use. Checked once on import, before any docker call.
# `\A` and `\Z`, not `^` and `$`: Python's `$` also matches before a trailing newline, so a name
# ending in one would pass both guards.
DATABASE_NAME = re.compile(r'\A[a-z][a-z0-9_]*\Z')
CREATE_DATABASE = re.compile(r'\ACREATE DATABASE [a-z][a-z0-9_]*;?\Z', re.IGNORECASE)


def targets(environ):
    """Returns (container, output directory, database), or exits naming every missing or malformed one."""
    container = environ.get('PDF_PROOF_CONTAINER', '')
    database = environ.get('PDF_PROOF_DATABASE', '')
    output = environ.get('PDF_PROOF_OUTPUT', '')
    problems = []
    if not container:
        problems.append('PDF_PROOF_CONTAINER is required')
    elif re.search(r'\s', container):
        problems.append('PDF_PROOF_CONTAINER must be a name without whitespace')
    if not database:
        problems.append('PDF_PROOF_DATABASE is required')
    elif not DATABASE_NAME.match(database) or 'pdf' not in database:
        problems.append('PDF_PROOF_DATABASE must match ^[a-z][a-z0-9_]*$ and contain "pdf": '
                        'the proofs never run against a shared baseline database')
    if not output:
        problems.append('PDF_PROOF_OUTPUT is required')
    elif output != output.strip():
        problems.append('PDF_PROOF_OUTPUT must be a directory path without surrounding whitespace')
    if problems:
        sys.exit('pdf-ledger proofs need explicit targets:\n  ' + '\n  '.join(problems))
    return container, Path(output), database


CONTAINER, OUT, DATABASE = targets(os.environ)
results = []


def run(sql, role='eyadex_app', ok=True, database=None):
    # `database` exists for one statement only, CREATE DATABASE: every other statement connects to the
    # validated proof database, so no caller can drift onto a shared one.
    if database is None:
        database = DATABASE
    if not DATABASE_NAME.match(database) or ('pdf' not in database and not CREATE_DATABASE.match(sql.strip())):
        raise SystemExit('proof statements connect to the proof database, or to a database whose name '
                         'contains "pdf"; only CREATE DATABASE may be sent to another database')
    p = subprocess.run(['docker', 'exec', '-i', CONTAINER, 'psql', '-XAt',
                        '-U', role, '-d', database, '-v', 'ON_ERROR_STOP=1'],
                       input=sql, text=True, encoding="utf-8", capture_output=True, timeout=90)
    results.append(dict(role=role, sql=sql, exit=p.returncode, stdout=p.stdout, stderr=p.stderr))
    if ok is not None:
        assert (p.returncode == 0) == ok, results[-1]
    return p


def evidence(name):
    """Writes what this run executed under the given output directory, creating it when it is missing.

    Every script writes its own evidence, so one run alone must not depend on an earlier script or on the
    caller having made the directory first.
    """
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT/name).write_text(json.dumps(results, indent=2), encoding='utf-8')


def isolation_sql():
    # The isolated psql connection reads stdin and cannot resolve host-side include paths.
    def expanded(path):
        lines = []
        for line in path.read_text(encoding='utf-8').splitlines():
            if line.startswith('\\ir '):
                lines.append(expanded(path.parent / line[4:]))
            else:
                lines.append(line)
        return '\n'.join(lines) + '\n'

    return expanded(Path(__file__).with_name('rls-isolation.sql'))


def uid(n):
    return f'00000000-0000-7000-8000-{n:012x}'


def scoped(n, sql):
    return f"SET app.clinic_id='{uid(n)}'; {sql}"


def insert(n, slot=1, job=None, invoice=None):
    job = job or str(uuid.uuid4())
    invoice = invoice or uid(n)
    return f"""INSERT INTO invoice_pdf_jobs
      (clinic_id,id,invoice_id,invoice_version,render_revision,clinic_slot,created_at,updated_at)
      VALUES ('{uid(n)}','{job}','{invoice}',1,'v1:1:1:1',{slot},now(),now());"""


def seed(first=1, last=103):
    run(f"""INSERT INTO clinics
      (id,slug,name_ar,name_en,specialty,default_language,timezone,status,expires_at,max_users,max_branches,created_at,updated_at)
      SELECT ('00000000-0000-7000-8000-'||lpad(to_hex(n),12,'0'))::uuid,'pdf-proof-'||n,
      'synthetic','synthetic','general','en','UTC','active',now()+interval '1 day',10,10,now(),now()
      FROM generate_series({first},{last}) n;
      INSERT INTO branches (clinic_id,id,name_ar,name_en,is_active,created_at,updated_at)
      SELECT id,id,'synthetic','synthetic',true,now(),now() FROM clinics WHERE slug LIKE 'pdf-proof-%' AND id BETWEEN '{uid(first)}'::uuid AND '{uid(last)}'::uuid;
      INSERT INTO patients (clinic_id,id,file_number,full_name,phone,birth_date,gender,registration_branch_id,status,created_at,updated_at)
      SELECT id,id,'1','synthetic','+96500000000','2000-01-01','male',id,'active',now(),now()
      FROM clinics WHERE slug LIKE 'pdf-proof-%' AND id BETWEEN '{uid(first)}'::uuid AND '{uid(last)}'::uuid;
      INSERT INTO invoices (clinic_id,id,branch_id,patient_id,year,number_seq,number,status,source,issued_at,
        currency,currency_exponent,subtotal_minor,discount_minor,tax_rate_bp,tax_minor,total_minor,created_by,created_at,updated_at)
      SELECT id,id,id,id,2026,1,'PROOF-1','issued','manual',now(),'KWD',3,0,0,0,0,0,id,now(),now()
      FROM clinics WHERE slug LIKE 'pdf-proof-%' AND id BETWEEN '{uid(first)}'::uuid AND '{uid(last)}'::uuid;""", 'eyadex_owner')


def count():
    p = run("SELECT admitted,(SELECT count(*) FROM invoice_pdf_jobs WHERE status IN ('queued','running','retry_wait')) FROM invoice_pdf_capacity", 'eyadex_owner')
    a, b = map(int, p.stdout.strip().split('|'))
    assert a == b
    return a


def proof():
    seed()
    assert run('SELECT current_user').stdout.strip() == 'eyadex_app'
    assert run('SELECT count(*) FROM invoice_pdf_jobs').stdout.strip() == '0'
    run(insert(1), ok=False)
    for role in ['eyadex_app', 'eyadex_platform', 'eyadex_auth', 'eyadex_dispatcher']:
        for statement in ['SELECT * FROM invoice_pdf_capacity', 'UPDATE invoice_pdf_capacity SET admitted=0',
                          'SELECT invoice_pdf_capacity_change()', 'ALTER TABLE invoice_pdf_jobs DISABLE TRIGGER ALL']:
            run(scoped(1, statement), role, False)
    for role in ['eyadex_platform', 'eyadex_auth', 'eyadex_dispatcher']:
        for table in ['invoice_pdf_jobs', 'invoice_pdf_upload_attempts', 'invoice_pdf_artifacts']:
            run(scoped(1, f'SELECT * FROM {table}'), role, False)
    run(scoped(1, insert(1, invoice=uid(2))), ok=False)
    run(scoped(1, insert(2)), ok=False)
    with concurrent.futures.ThreadPoolExecutor(max_workers=101) as pool:
        admissions = list(pool.map(lambda n: run(scoped(n, insert(n)), ok=None), range(1,102)))
    assert sum(p.returncode == 0 for p in admissions) == 100
    assert all(p.returncode == 0 or "invoice_pdf_capacity_admitted_check" in p.stderr
               for p in admissions), "non-quota global admission failure"
    assert count() == 100
    run(scoped(102, insert(102)), ok=False)
    # Release once; repeated terminal transition must not decrement again.
    admitted = int(run('SELECT min(clinic_id::text) FROM invoice_pdf_jobs', 'eyadex_owner').stdout.strip()[-12:],16)
    release = "UPDATE invoice_pdf_jobs SET status='cancelled',clinic_slot=NULL"
    run(scoped(admitted, 'BEGIN; '+release+'; ROLLBACK;'))
    assert count() == 100
    run(scoped(admitted, release))
    run(scoped(admitted, release))
    assert count() == 99
    run(scoped(102, 'BEGIN; '+insert(102)+' ROLLBACK;'))
    assert count() == 99
    run(scoped(102, insert(102)))
    assert count() == 100
    for n in range(1,104):
        run(scoped(n, release))
    assert count() == 0
    # Same clinic: distinct invoice versions avoid dedup while racing for ten slots.
    with concurrent.futures.ThreadPoolExecutor(max_workers=11) as pool:
        admissions = list(pool.map(lambda n: run(scoped(103, insert(103, (n-1)%10+1).replace("'v1:1:1:1'", f"'v{n}:1:1:1'")), ok=None), range(1,12)))
    assert sum(p.returncode == 0 for p in admissions) == 10
    assert all(p.returncode == 0 or "invoice_pdf_clinic_capacity" in p.stderr
               for p in admissions), "non-quota clinic admission failure"
    assert count() == 10
    assert run(scoped(1, 'SELECT count(*) FROM invoice_pdf_jobs WHERE clinic_id=\''+uid(103)+'\'')).stdout.strip().endswith('0')
    run(scoped(103, 'DELETE FROM invoice_pdf_jobs'), ok=False)
    run(scoped(103, 'UPDATE invoice_pdf_jobs SET invoice_version=2'), ok=False)
    run(scoped(103, "UPDATE invoice_pdf_jobs SET status='running'"), ok=False)
    run(scoped(103, 'UPDATE invoice_pdf_jobs SET clinic_slot=NULL'), ok=False)
    run(scoped(103, "UPDATE invoice_pdf_jobs SET render_revision='v2:1:1:1'"), ok=False)
    run(scoped(103, "INSERT INTO invoice_pdf_jobs SELECT * FROM invoice_pdf_jobs ON CONFLICT DO NOTHING"))
    assert count() == 10
    run(scoped(103, "UPDATE invoice_pdf_jobs SET status='running',attempt=attempt+1,fence=fence+1,lease_token=gen_random_uuid(),lease_until=now()+interval '20 seconds',deadline_at=now()+interval '60 seconds'"))
    assert count() == 10
    run(scoped(103, 'UPDATE invoice_pdf_jobs SET fence=0'), ok=False)
    run(scoped(103, "UPDATE invoice_pdf_jobs SET status='retry_wait',retry_count=1,next_attempt_at=now()+interval '30 seconds',lease_token=NULL,lease_until=NULL,deadline_at=NULL"))
    assert count() == 10
    run(scoped(103, release), ok=False)
    # Failed transition preserves both row and capacity, including the retry timestamp constraint.
    assert count() == 10
    run(scoped(103, release+',next_attempt_at=NULL'))
    assert count() == 0
    # Display changes increment; unrelated changes do not; callers cannot forge revisions.
    for table, column, predicate in [('clinics','name_en',f"id='{uid(103)}'"),
                                     ('branches','name_en',f"clinic_id='{uid(103)}'"),
                                     ('patients','full_name',f"clinic_id='{uid(103)}'")]:
        run(scoped(103, f"UPDATE {table} SET {column}='changed' WHERE {predicate}"))
        assert run(scoped(103, f'SELECT pdf_display_revision FROM {table} WHERE {predicate}')).stdout.strip().endswith('2')
        run(scoped(103, f'UPDATE {table} SET updated_at=now() WHERE {predicate}'))
        assert run(scoped(103, f'SELECT pdf_display_revision FROM {table} WHERE {predicate}')).stdout.strip().endswith('2')
        run(scoped(103, f'UPDATE {table} SET pdf_display_revision=999 WHERE {predicate}'), ok=False)


if __name__ == '__main__':
    try:
        proof()
        print('PASS: isolated roles, 101 global, 11 clinic, rollback, release, revisions')
    finally:
        evidence('proof.json')

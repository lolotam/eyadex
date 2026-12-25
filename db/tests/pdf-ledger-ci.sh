#!/usr/bin/env bash
# Called inside the disposable CI PostgreSQL service, and again on a persistent container: that second
# run finds the databases of the first. With PDF_PROOF_DROP_LEFTOVERS=1 they are dropped before they
# are made again, for a container that may be reset, never a shared one. The suite leaves its databases
# in place when it ends: a later CI step reads the proof database.
set -euo pipefail
: "${PDF_PROOF_CONTAINER:?}"
: "${PDF_PROOF_DATABASE:?}"
: "${PDF_PROOF_OUTPUT:?}"
mkdir -p "$PDF_PROOF_OUTPUT"

in_container() { docker exec "$PDF_PROOF_CONTAINER" "$@"; }

# The proof module validates the database name when it is imported, which is after the drop below, so
# the same rule is applied here first: nothing is dropped on a name that module would refuse. The module
# sets no length limit; here there is one, because PostgreSQL cuts an identifier at 63 bytes, and a longer
# name would drop a database other than the one named.
valid_name() {
  local LC_ALL=C
  [[ "$1" =~ ^[a-z][a-z0-9_]*$ ]] && [ "${#1}" -le 63 ]
}

drop_leftovers() {
  local problem="" leftover
  if ! valid_name "$PDF_PROOF_DATABASE"; then
    problem="it does not match ^[a-z][a-z0-9_]*$, or is longer than 63 bytes"
  elif [[ "$PDF_PROOF_DATABASE" != *pdf* ]]; then
    problem='it does not contain "pdf"'
  elif [[ "$PDF_PROOF_DATABASE" == eyadex_pdf_role_preflight || "$PDF_PROOF_DATABASE" == eyadex_pdf_rollback ]]; then
    problem="the suite uses that name itself"
  fi
  if [ -n "$problem" ]; then
    echo "pdf-ledger-ci: PDF_PROOF_DROP_LEFTOVERS=1 would drop '$PDF_PROOF_DATABASE' and $problem; nothing was dropped" >&2
    exit 1
  fi
  for leftover in eyadex_pdf_role_preflight "$PDF_PROOF_DATABASE" eyadex_pdf_rollback; do
    in_container dropdb -U eyadex_owner --if-exists "$leftover"
  done
}

hint() {
  echo "pdf-ledger-ci: '$1' exists, left by a former run; rerun with PDF_PROOF_DROP_LEFTOVERS=1 on a container that may be reset" >&2
}

# A database that exists is what a former run left on a persistent container. Any other failure of
# createdb is not, and gets no hint.
create_database() {
  local answer
  if ! answer=$(in_container createdb -U eyadex_owner -T eyadex "$1" 2>&1); then
    printf '%s\n' "$answer" >&2
    if grep -q 'already exists' <<<"$answer"; then hint "$1"; fi
    exit 1
  fi
}

# The role preflight creates its own database, so a leftover makes it fail at that statement, and that
# is where a second run stops first. The hint is tied to that failure alone. The script prints once, at
# its end, so holding its output until then changes nothing a reader sees; its stderr is kept in the
# evidence directory, where an interrupted run leaves it with the other evidence, until it is read.
run_role_preflight() {
  local output status=0
  local errors="$PDF_PROOF_OUTPUT/role-preflight.stderr"
  output=$(PDF_PROOF_ROLE_PREFLIGHT=1 python3 db/tests/pdf-ledger-role-preflight.py 2>"$errors") || status=$?
  cat "$errors" >&2
  [ -n "$output" ] && printf '%s\n' "$output"
  if [ "$status" -ne 0 ] && grep -q "database \"eyadex_pdf_role_preflight\" already exists" "$errors"; then
    hint eyadex_pdf_role_preflight
  fi
  rm -f "$errors"
  return "$status"
}

if [ "${PDF_PROOF_DROP_LEFTOVERS:-}" = "1" ]; then
  drop_leftovers
fi
run_role_preflight
create_database "$PDF_PROOF_DATABASE"
docker exec -i "$PDF_PROOF_CONTAINER" psql -U eyadex_owner -d "$PDF_PROOF_DATABASE" -v ON_ERROR_STOP=1 < db/sql/0022_revoke_temporary.sql
python3 db/tests/pdf-ledger-proof.py
python3 db/tests/pdf-ledger-integrity.py
python3 db/tests/pdf-ledger-transitions.py
python3 db/tests/pdf-ledger-lifecycle.py
python3 db/tests/pdf-ledger-clock-races.py
create_database eyadex_pdf_rollback
docker exec -i "$PDF_PROOF_CONTAINER" psql -U eyadex_owner -d eyadex_pdf_rollback -v ON_ERROR_STOP=1 < db/sql/0022_revoke_temporary.sql
PDF_PROOF_DATABASE=eyadex_pdf_rollback python3 db/tests/pdf-ledger-rollback.py

#!/usr/bin/env bash
# Stub binaries and assertion helpers for db/tests/pdf-ledger-ci-kit.sh.
# Sourced by the kit; never run on its own.

create_stubs() {
  local work="$1"
  mkdir -p "$work/bin" "$work/out"

  cat >"$work/bin/docker" <<'EOF'
#!/usr/bin/env bash
# Encode each argument on one log line so spaces or trailing newlines stay exact.
set -euo pipefail
cat >/dev/null
encode() {
  local s="$1"
  s=${s//\\/\\\\}; s=${s//|/\\p}; s=${s//$'\n'/\\n}; s=${s//$'\t'/\\t}; s=${s//$'\r'/\\r}
  printf '%s' "$s"
}
line="docker"
for arg in "$@"; do line="${line}|$(encode "$arg")"; done
printf '%s\n' "$line" >>"$STUB_LOG"

cmd_idx=3
if [ "${1:-}" = "exec" ] && [ "${2:-}" = "-i" ]; then cmd_idx=4; fi
cmd="${!cmd_idx:-}"

if [ "$cmd" = "createdb" ]; then
  target_db="${@: -1}"
  if [ -n "${STUB_FAIL_CREATEDB:-}" ] && [ "$target_db" = "$STUB_FAIL_CREATEDB" ]; then
    printf 'createdb: error: connection to server failed\n' >&2
    exit 1
  fi
  for existing in ${STUB_EXISTING_DBS:-}; do
    if [ "$target_db" = "$existing" ]; then
      printf 'createdb: error: database creation failed: ERROR:  database "%s" already exists\n' "$target_db" >&2
      exit 1
    fi
  done
fi
EOF

  cat >"$work/bin/python3" <<'EOF'
#!/usr/bin/env bash
# Record only the script call; the proof modules need a real PostgreSQL cluster.
set -euo pipefail
encode() {
  local s="$1"
  s=${s//\\/\\\\}; s=${s//|/\\p}; s=${s//$'\n'/\\n}; s=${s//$'\t'/\\t}; s=${s//$'\r'/\\r}
  printf '%s' "$s"
}
line="python3"
for arg in "$@"; do line="${line}|$(encode "$arg")"; done
printf '%s\n' "$line" >>"$STUB_LOG"

if [ "${1:-}" = "db/tests/pdf-ledger-role-preflight.py" ]; then
  # Mirrors db/tests/pdf-ledger-role-preflight.py:8-9 (refuses to run without opt-in).
  if [ "${PDF_PROOF_ROLE_PREFLIGHT:-}" != "1" ]; then
    printf 'PDF_PROOF_ROLE_PREFLIGHT=1 requires an isolated disposable cluster\n' >&2
    exit 1
  fi
fi
if [ "${1:-}" = "db/tests/pdf-ledger-role-preflight.py" ] && [ "${STUB_PYTHON_OK_ALREADY_EXISTS:-}" = "1" ]; then
  printf "AssertionError: {'role': 'eyadex_owner', 'sql': 'CREATE DATABASE eyadex_pdf_role_preflight', 'exit': 3, 'stdout': '', 'stderr': 'ERROR:  database \"eyadex_pdf_role_preflight\" already exists\\\\n'}\n" >&2
  exit 0
fi
if [ -n "${STUB_FAIL_PYTHON:-}" ] && [ "${1:-}" = "$STUB_FAIL_PYTHON" ]; then
  printf 'python3: stub stdout for %s\n' "$1"
  if [ "$1" = "db/tests/pdf-ledger-role-preflight.py" ] && [ "${STUB_PYTHON_ALREADY_EXISTS:-}" = "1" ]; then
    # Matches the AssertionError line in i198b-real-final.log (not a bare leading ERROR:).
    printf "AssertionError: {'role': 'eyadex_owner', 'sql': 'CREATE DATABASE eyadex_pdf_role_preflight', 'exit': 3, 'stdout': '', 'stderr': 'ERROR:  database \"eyadex_pdf_role_preflight\" already exists\\\\n'}\n" >&2
  else
    printf "AssertionError: {'role': 'eyadex_owner', 'sql': 'SELECT 1', 'exit': 1, 'stdout': '', 'stderr': 'ERROR:  stub failure for %s\\\\n'}\n" "$1" >&2
  fi
  exit 1
fi
EOF
  chmod +x "$work/bin/docker" "$work/bin/python3"
}

expected_base_calls() {
  local db="$1"
  cat <<EOF
python3|db/tests/pdf-ledger-role-preflight.py
docker|exec|${container}|createdb|-U|eyadex_owner|-T|eyadex|${db}
docker|exec|-i|${container}|psql|-U|eyadex_owner|-d|${db}|-v|ON_ERROR_STOP=1
python3|db/tests/pdf-ledger-proof.py
python3|db/tests/pdf-ledger-integrity.py
python3|db/tests/pdf-ledger-transitions.py
python3|db/tests/pdf-ledger-lifecycle.py
python3|db/tests/pdf-ledger-clock-races.py
docker|exec|${container}|createdb|-U|eyadex_owner|-T|eyadex|eyadex_pdf_rollback
docker|exec|-i|${container}|psql|-U|eyadex_owner|-d|eyadex_pdf_rollback|-v|ON_ERROR_STOP=1
python3|db/tests/pdf-ledger-rollback.py
EOF
}

first_diff() {
  local expected="$1" actual="$2" n1 n2 max i=1 e a
  n1=$(wc -l <"$expected" | tr -d ' ')
  n2=$(wc -l <"$actual" | tr -d ' ')
  max=$((n1 > n2 ? n1 : n2))
  while [ "$i" -le "$max" ]; do
    e=$(sed -n "${i}p" "$expected")
    a=$(sed -n "${i}p" "$actual")
    if [ "$e" != "$a" ]; then
      printf 'line %d: expected <%s>, got <%s>' "$i" "$e" "$a"
      return 1
    fi
    i=$((i + 1))
  done
}

# Validate one dropdb call without pinning optional -i or --if-exists flag position.
check_dropdb_call() {
  local line="$1" db="$2" idx=2 has_if_exists=0 has_owner=0 last
  local -a parts
  IFS='|' read -r -a parts <<<"$line"
  [ "${parts[0]:-}" = "docker" ] && [ "${parts[1]:-}" = "exec" ] || return 1
  if [ "${parts[$idx]:-}" = "-i" ]; then idx=$((idx + 1)); fi
  [ "${parts[$idx]:-}" = "$container" ] || return 1
  idx=$((idx + 1))
  [ "${parts[$idx]:-}" = "dropdb" ] || return 1
  idx=$((idx + 1))
  last=$(( ${#parts[@]} - 1 ))
  [ "${parts[$last]:-}" = "$db" ] || return 1
  while [ "$idx" -lt "$last" ]; do
    case "${parts[$idx]}" in
      --if-exists) has_if_exists=1 ;;
      -U)
        idx=$((idx + 1))
        [ "${parts[$idx]:-}" = "eyadex_owner" ] || return 1
        has_owner=1
        ;;
      *) return 1 ;;
    esac
    idx=$((idx + 1))
  done
  [ "$has_if_exists" = 1 ] && [ "$has_owner" = 1 ]
}

run_runner() {
  local log="$1" out_file="$2" db="$3" existing="$4" rc=0
  shift 4
  : >"$log"
  rm -f "$work/out/role-preflight.stderr"
  # Detach stdin so the stub docker's `cat >/dev/null` never blocks on the caller's pipe.
  (
    cd "$repo_root"
    env -i \
      PATH="$work/bin:$PATH" \
      STUB_LOG="$log" \
      STUB_EXISTING_DBS="$existing" \
      PDF_PROOF_CONTAINER="$container" \
      PDF_PROOF_DATABASE="$db" \
      PDF_PROOF_OUTPUT="$work/out" \
      "$@" \
      bash "$runner" </dev/null
  ) >"$out_file" 2>&1 || rc=$?
  return "$rc"
}

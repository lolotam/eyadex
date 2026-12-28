#!/usr/bin/env bash
# Self-test for db/tests/pdf-ledger-ci.sh using stub docker and python3 binaries.
# Needs no database and no Docker daemon.
set -euo pipefail

t_dir=$(cd "$(dirname "$0")" && pwd)
repo_root=$(cd "$t_dir/../.." && pwd)
runner="db/tests/pdf-ledger-ci.sh"
container="ci-pg-stub"
default_db="eyadex_pdf_proof"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
# shellcheck source=db/tests/pdf-ledger-ci-stubs.sh
. "$t_dir/pdf-ledger-ci-stubs.sh"
create_stubs "$work"

failures=0
pass() { printf 'pdf-ledger-ci-kit: PASS: %s\n' "$1"; }
fail_point() {
  printf 'pdf-ledger-ci-kit: FAIL: %s: %s\n' "$1" "$2" >&2
  failures=$((failures + 1))
}

check_point_1() {
  local log="$work/p1.log" out="$work/p1.out" exp="$work/p1.exp" diff_msg=""
  expected_base_calls "$default_db" >"$exp"
  if ! run_runner "$log" "$out" "$default_db" ""; then
    fail_point "1 (default calls)" "runner exited non-zero: $(tr '\n' ' ' <"$out")"; return
  fi
  if grep -q '|dropdb|' "$log"; then
    fail_point "1 (default calls)" "unexpected dropdb call: $(grep -m1 '|dropdb|' "$log")"; return
  fi
  if ! diff_msg=$(first_diff "$exp" "$log"); then
    fail_point "1 (default calls)" "$diff_msg"; return
  fi
  if [ -s "$out" ]; then
    fail_point "1 (default calls)" "expected empty output on success, got <$(tr '\n' ' ' <"$out")>"; return
  fi
  if [ -e "$work/out/role-preflight.stderr" ]; then
    fail_point "1 (default calls)" "role-preflight.stderr was left in output directory"; return
  fi
  pass "1 (default calls match unchanged runner with no dropdb, empty output, and no leftover stderr file)"
}

check_point_2() {
  local db="eyadex_pdf_custom" log="$work/p2.log" out="$work/p2.out"
  local exp="$work/p2.exp" rest="$work/p2.rest" diff_msg="" total i=1 target actual_line
  expected_base_calls "$db" >"$exp"
  if ! run_runner "$log" "$out" "$db" "" "PDF_PROOF_DROP_LEFTOVERS=1"; then
    fail_point "2 (drop leftovers)" "runner exited non-zero: $(tr '\n' ' ' <"$out")"; return
  fi
  total=$(wc -l <"$log" | tr -d ' ')
  if [ "$total" -lt 3 ]; then
    fail_point "2 (drop leftovers)" "expected 3 dropdb calls before baseline, got $total"; return
  fi
  for target in eyadex_pdf_role_preflight "$db" eyadex_pdf_rollback; do
    actual_line=$(sed -n "${i}p" "$log")
    if ! check_dropdb_call "$actual_line" "$target"; then
      fail_point "2 (drop leftovers)" "line $i: expected dropdb --if-exists -U eyadex_owner for $target, got <$actual_line>"
      return
    fi
    i=$((i + 1))
  done
  sed -n '4,$p' "$log" >"$rest"
  if ! diff_msg=$(first_diff "$exp" "$rest"); then
    fail_point "2 (drop leftovers)" "after dropdb: $diff_msg"; return
  fi
  pass "2 (PDF_PROOF_DROP_LEFTOVERS=1 drops the three leftovers in order before the suite)"
}

check_point_3() {
  local over_63
  over_63="$(printf 'a%.0s' {1..63})pdfx"
  local -a bad_names=(
    "eyadex_other"
    "eyadex_Pdf_proof"
    "eyadex_pdf proof"
    "1eyadex_pdf_proof"
    "eyadex-pdf-proof"
    $'eyadex_pdf_proof\n'
    "eyadex_pdf_role_preflight"
    "eyadex_pdf_rollback"
    "$over_63"
  )
  local idx=0 bad log out
  for bad in "${bad_names[@]}"; do
    idx=$((idx + 1)); log="$work/p3_${idx}.log"; out="$work/p3_${idx}.out"
    if run_runner "$log" "$out" "$bad" "" "PDF_PROOF_DROP_LEFTOVERS=1"; then
      fail_point "3 (invalid db name)" "accepted invalid PDF_PROOF_DATABASE <${bad//$'\n'/\\n}>"; return
    fi
    if grep -q '^docker|' "$log"; then
      fail_point "3 (invalid db name)" "ran docker for <${bad//$'\n'/\\n}>: $(grep -m1 '^docker|' "$log")"; return
    fi
    if [ ! -s "$out" ]; then
      fail_point "3 (invalid db name)" "exited non-zero without a message for <${bad//$'\n'/\\n}>"; return
    fi
  done
  pass "3 (PDF_PROOF_DROP_LEFTOVERS=1 rejects 6 invalid, 2 reserved, and >63-byte names before docker)"
}

check_point_3b() {
  local db log="$work/p3b.log" out="$work/p3b.out" exp="$work/p3b.exp" rest="$work/p3b.rest" diff_msg="" total i=1 target actual_line
  db="$(printf 'a%.0s' {1..59})_pdf"
  expected_base_calls "$db" >"$exp"
  if ! run_runner "$log" "$out" "$db" "" "PDF_PROOF_DROP_LEFTOVERS=1"; then
    fail_point "3b (63-byte db name)" "rejected valid 63-byte name: $(tr '\n' ' ' <"$out")"; return
  fi
  total=$(wc -l <"$log" | tr -d ' ')
  if [ "$total" -ne 14 ]; then
    fail_point "3b (63-byte db name)" "expected 14 calls (3 dropdb + 11 base), got $total"; return
  fi
  for target in eyadex_pdf_role_preflight "$db" eyadex_pdf_rollback; do
    actual_line=$(sed -n "${i}p" "$log")
    if ! check_dropdb_call "$actual_line" "$target"; then
      fail_point "3b (63-byte db name)" "line $i: expected dropdb for $target, got <$actual_line>"; return
    fi
    i=$((i + 1))
  done
  sed -n '4,$p' "$log" >"$rest"
  if ! diff_msg=$(first_diff "$exp" "$rest"); then
    fail_point "3b (63-byte db name)" "after dropdb: $diff_msg"; return
  fi
  pass "3b (PDF_PROOF_DROP_LEFTOVERS=1 accepts a valid 63-byte name containing pdf)"
}

check_point_4() {
  local -a cases=("$default_db:2" "eyadex_pdf_rollback:9")
  local entry target stop_line log out calls
  for entry in "${cases[@]}"; do
    target="${entry%%:*}"; stop_line="${entry##*:}"
    log="$work/p4_${target}.log"; out="$work/p4_${target}.out"
    if run_runner "$log" "$out" "$default_db" "$target"; then
      fail_point "4 (existing db message)" "runner exited 0 when $target already existed"; return
    fi
    calls=$(wc -l <"$log" | tr -d ' ')
    if [ "$calls" != "$stop_line" ]; then
      fail_point "4 (existing db message)" "expected $stop_line calls when $target exists, got $calls"; return
    fi
    if ! grep -F -- "$target" "$out" | grep -qF "PDF_PROOF_DROP_LEFTOVERS=1"; then
      fail_point "4 (existing db message)" "no single line naming $target and PDF_PROOF_DROP_LEFTOVERS=1: $(tr '\n' ' ' <"$out")"
      return
    fi
  done
  pass "4 (existing database stops immediately with one line naming db and PDF_PROOF_DROP_LEFTOVERS=1)"
}

check_point_4b() {
  local log="$work/p4b.log" out="$work/p4b.out" calls
  if run_runner "$log" "$out" "$default_db" "" "STUB_FAIL_CREATEDB=$default_db"; then
    fail_point "4b (other createdb failure)" "runner exited 0 when createdb failed"; return
  fi
  calls=$(wc -l <"$log" | tr -d ' ')
  if [ "$calls" != "2" ]; then
    fail_point "4b (other createdb failure)" "expected 2 calls when createdb failed, got $calls"; return
  fi
  if ! grep -qF "connection to server failed" "$out"; then
    fail_point "4b (other createdb failure)" "createdb error was lost: $(tr '\n' ' ' <"$out")"; return
  fi
  if grep -qF "PDF_PROOF_DROP_LEFTOVERS=1" "$out"; then
    fail_point "4b (other createdb failure)" "unexpected PDF_PROOF_DROP_LEFTOVERS=1 hint: $(tr '\n' ' ' <"$out")"; return
  fi
  pass "4b (non-already-exists createdb failure stops immediately and prints no hint)"
}

check_point_5() {
  local exp="$work/p5.exp" val idx=0 log out diff_msg=""
  expected_base_calls "$default_db" >"$exp"
  for val in "0" "true" "yes" "" " 1"; do
    idx=$((idx + 1)); log="$work/p5_${idx}.log"; out="$work/p5_${idx}.out"
    if ! run_runner "$log" "$out" "$default_db" "" "PDF_PROOF_DROP_LEFTOVERS=$val"; then
      fail_point "5 (other values)" "PDF_PROOF_DROP_LEFTOVERS=<$val> exited non-zero: $(tr '\n' ' ' <"$out")"; return
    fi
    if ! diff_msg=$(first_diff "$exp" "$log"); then
      fail_point "5 (other values)" "PDF_PROOF_DROP_LEFTOVERS=<$val>: $diff_msg"; return
    fi
  done
  pass "5 (non-1 values of PDF_PROOF_DROP_LEFTOVERS behave as unset)"
}

check_point_6() {
  local mode log out last_call after_start
  for mode in "unset" "1"; do
    log="$work/p6_${mode}.log"; out="$work/p6_${mode}.out"
    if [ "$mode" = "unset" ]; then
      run_runner "$log" "$out" "$default_db" "" || { fail_point "6 (keep databases)" "mode=unset exited non-zero"; return; }
    else
      run_runner "$log" "$out" "$default_db" "" "PDF_PROOF_DROP_LEFTOVERS=1" || { fail_point "6 (keep databases)" "mode=1 exited non-zero"; return; }
    fi
    last_call=$(tail -n 1 "$log")
    if [ "$last_call" != "python3|db/tests/pdf-ledger-rollback.py" ]; then
      fail_point "6 (keep databases)" "mode=$mode ended with <$last_call>"; return
    fi
    # A dropdb after the first non-dropdb call means the runner cleaned up after itself.
    after_start=$(awk '/\|dropdb\|/ { if (started) print; next } { started = 1 }' "$log")
    if [ -n "$after_start" ]; then
      fail_point "6 (keep databases)" "mode=$mode dropped a database after starting: $after_start"; return
    fi
  done
  pass "6 (databases stay in place at the end of every run)"
}

check_point_7a() {
  local db="eyadex_pdf_role_preflight" script="db/tests/pdf-ledger-role-preflight.py"
  local log="$work/p7a.log" out="$work/p7a.out" calls line1
  local err_text="AssertionError: {'role': 'eyadex_owner', 'sql': 'CREATE DATABASE ${db}', 'exit': 3, 'stdout': '', 'stderr': 'ERROR:  database \"${db}\" already exists\\n'}"
  local out_text="python3: stub stdout for ${script}"
  if run_runner "$log" "$out" "$default_db" "$db" \
    "STUB_FAIL_PYTHON=$script" "STUB_PYTHON_ALREADY_EXISTS=1"; then
    fail_point "7a (preflight already exists)" "runner exited 0 when role preflight failed"; return
  fi
  calls=$(wc -l <"$log" | tr -d ' ')
  line1=$(sed -n '1p' "$log")
  if [ "$calls" != "1" ] || [ "$line1" != "python3|$script" ]; then
    fail_point "7a (preflight already exists)" "expected only 1 call (python3|$script), got $calls (line 1: <$line1>)"; return
  fi
  if ! grep -qF "$err_text" "$out"; then
    fail_point "7a (preflight already exists)" "script stderr was lost: $(tr '\n' ' ' <"$out")"; return
  fi
  if ! grep -qF "$out_text" "$out"; then
    fail_point "7a (preflight already exists)" "script stdout was lost: $(tr '\n' ' ' <"$out")"; return
  fi
  if ! grep -F -- "$db" "$out" | grep -qF "PDF_PROOF_DROP_LEFTOVERS=1"; then
    fail_point "7a (preflight already exists)" "no single line naming $db and PDF_PROOF_DROP_LEFTOVERS=1: $(tr '\n' ' ' <"$out")"
    return
  fi
  if [ -e "$work/out/role-preflight.stderr" ]; then
    fail_point "7a (preflight already exists)" "role-preflight.stderr was left in output directory"; return
  fi
  pass "7a (preflight already-exists stops after 1 call, preserves stdout/stderr, removes stderr file, and prints hint)"
}

check_point_7b() {
  local db="eyadex_pdf_role_preflight" script="db/tests/pdf-ledger-role-preflight.py"
  local log="$work/p7b.log" out="$work/p7b.out" calls line1
  local err_text="AssertionError: {'role': 'eyadex_owner', 'sql': 'SELECT 1', 'exit': 1, 'stdout': '', 'stderr': 'ERROR:  stub failure for ${script}\\n'}"
  local out_text="python3: stub stdout for ${script}"
  # Pass db in STUB_EXISTING_DBS to confirm existence alone does not trigger the hint.
  if run_runner "$log" "$out" "$default_db" "$db" "STUB_FAIL_PYTHON=$script"; then
    fail_point "7b (preflight other failure)" "runner exited 0 when role preflight failed"; return
  fi
  calls=$(wc -l <"$log" | tr -d ' ')
  line1=$(sed -n '1p' "$log")
  if [ "$calls" != "1" ] || [ "$line1" != "python3|$script" ]; then
    fail_point "7b (preflight other failure)" "expected only 1 call (python3|$script), got $calls (line 1: <$line1>)"; return
  fi
  if ! grep -qF "$err_text" "$out"; then
    fail_point "7b (preflight other failure)" "script stderr was lost: $(tr '\n' ' ' <"$out")"; return
  fi
  if ! grep -qF "$out_text" "$out"; then
    fail_point "7b (preflight other failure)" "script stdout was lost: $(tr '\n' ' ' <"$out")"; return
  fi
  if grep -qF "PDF_PROOF_DROP_LEFTOVERS=1" "$out"; then
    fail_point "7b (preflight other failure)" "unexpected PDF_PROOF_DROP_LEFTOVERS=1 hint: $(tr '\n' ' ' <"$out")"; return
  fi
  if [ -e "$work/out/role-preflight.stderr" ]; then
    fail_point "7b (preflight other failure)" "role-preflight.stderr was left in output directory"; return
  fi
  pass "7b (other preflight failure stops after 1 call, preserves stdout/stderr, removes stderr file, and prints no hint)"
}

check_point_7c() {
  local db="eyadex_pdf_role_preflight" log="$work/p7c.log" out="$work/p7c.out" exp="$work/p7c.exp" diff_msg=""
  local err_text="ERROR:  database \"${db}\" already exists"
  expected_base_calls "$default_db" >"$exp"
  if ! run_runner "$log" "$out" "$default_db" "" "STUB_PYTHON_OK_ALREADY_EXISTS=1"; then
    fail_point "7c (preflight ok with already-exists stderr)" "runner exited non-zero: $(tr '\n' ' ' <"$out")"; return
  fi
  if ! diff_msg=$(first_diff "$exp" "$log"); then
    fail_point "7c (preflight ok with already-exists stderr)" "$diff_msg"; return
  fi
  if ! grep -qF "$err_text" "$out"; then
    fail_point "7c (preflight ok with already-exists stderr)" "script stderr was lost: $(tr '\n' ' ' <"$out")"; return
  fi
  if grep -qF "PDF_PROOF_DROP_LEFTOVERS=1" "$out"; then
    fail_point "7c (preflight ok with already-exists stderr)" "unexpected PDF_PROOF_DROP_LEFTOVERS=1 hint: $(tr '\n' ' ' <"$out")"; return
  fi
  if [ -e "$work/out/role-preflight.stderr" ]; then
    fail_point "7c (preflight ok with already-exists stderr)" "role-preflight.stderr was left in output directory"; return
  fi
  pass "7c (preflight exit 0 with already-exists stderr continues with no hint and removes stderr file)"
}

check_point_1
check_point_2
check_point_3
check_point_3b
check_point_4
check_point_4b
check_point_5
check_point_6
check_point_7a
check_point_7b
check_point_7c

if [ "$failures" -ne 0 ]; then
  printf 'pdf-ledger-ci-kit: %d/11 checks failed\n' "$failures" >&2
  exit 1
fi
printf 'pdf-ledger-ci-kit: all 11 checks passed\n'

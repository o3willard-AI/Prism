#!/usr/bin/env bash
# CI runner for the Prism e2e suites.
#
# Exit-code contract (per suite):
#   0 — pass
#   1 — real regression (fail)
#   2 — environment not ready (missing key/cert/service — a CI-setup fault,
#       not a product red)
#   3 — no browser — could not run, not a failure
#
# The runner maps those onto a single job verdict:
#   any exit 1 or 2  -> job fails (regression or setup fault)
#   exit 3 only      -> job passes with a skip note (browser unavailable)
#   all exit 0       -> job passes
#
# Usage: scripts/ci-run.sh <suite> [<suite> ...]
#   <suite> is the suite id without the e2e-verify- prefix, e.g. f10 f12 f13
#   Suites run strictly serially: they share the vault and a few leave residue,
#   so concurrency is not supported (and would corrupt the residue checks).
set -uo pipefail
cd "$(dirname "$0")/.."

fail=0
setup_fault=0
skipped=0

# The suites share the vault and many leave residue behind (seeds, genesis
# requirements, source mirrors, private artifacts, probe files) in a variety
# of dirs — not just the handful a given suite cleans for itself. A
# residue-checking suite (f23/f24) only passes if the vault is empty of
# today's files when it runs, so clean the WHOLE vault before each suite, not
# a per-suite whitelist. Test residue is always dated YYYY-MM-DD-* (the same
# clock the suites and the residue checks use), so a date-scoped find is safe:
# the shipped, git-tracked vault seed is never date-prefixed and is preserved.
clean_vault() {
  local today
  today=$(date +%Y-%m-%d)
  find prism/vault -name "${today}-*" -type f -delete 2>/dev/null
}

collect() {
  local suite="$1" rc="$2"
  case "$rc" in
    0)
      echo "PASS ${suite} (exit 0)"
      ;;
    2)
      echo "SETUP-FAULT ${suite} (exit 2) — environment not ready, not a product red"
      setup_fault=1
      fail=1
      ;;
    3)
      echo "SKIP ${suite} (exit 3) — no browser available"
      skipped=$((skipped+1))
      ;;
    *)
      echo "FAIL ${suite} (exit ${rc})"
      fail=1
      ;;
  esac
}

for suite in "$@"; do
  script=""
  for ext in js py; do
    if [ -f "scripts/e2e-verify-${suite}.${ext}" ]; then
      script="scripts/e2e-verify-${suite}.${ext}"
      break
    fi
  done
  if [ -z "$script" ]; then
    echo "::error::suite '${suite}' not found (scripts/e2e-verify-${suite}.{js,py})"
    fail=1
    continue
  fi

  clean_vault
  echo "================================================================"
  echo "RUN  ${suite}  (${script})"
  echo "================================================================"
  attempt() {
    if [ "${script##*.}" = "py" ]; then
      python3 "$script"
    else
      node "$script"
    fi
  }
  # Browser-launch contention on shared CI runners is a timing fault, not a
  # regression: retry ONCE only on the exact 'Chrome did not start' signature,
  # after re-cleaning the vault AND removing untracked residue (stub configs
  # are untracked by design), so the retry reproduces the matrix isolation.
  rc=0; log=$(mktemp)
  attempt >"$log" 2>&1; rc=$?; cat "$log"
  if [ "$rc" -ne 0 ] && grep -q "Chrome did not start" "$log"; then
    echo "RETRY ${suite}: Chrome launch timed out once — re-cleaning vault, one retry"
    today=$(date +%Y-%m-%d)
    find prism/vault -name "${today}-*" -type f -delete 2>/dev/null
    git clean -fdq prism/vault
    sleep 5
    attempt >"$log" 2>&1; rc=$?; cat "$log"
  fi
  rm -f "$log"
  collect "$suite" "$rc"
done

echo "================================================================"
echo "ci-run summary: ${skipped} skipped (no browser), fail=${fail}"
echo "================================================================"

if [ "$setup_fault" -eq 1 ]; then
  echo "::error::one or more suites exited 2 — the CI environment is not ready (missing key/cert/service). Fix the runner, not the product."
fi
exit "$fail"

#!/usr/bin/env bash
# Scans `main` of every repo in repos.conf (or only the boards given as
# arguments) and imports each report into SecObserve. Report names are fixed
# per scanner: SecObserve resolves what a scanner no longer reports by
# product + branch + file name.
set -uo pipefail

DIR="${SECOBSERVE_HOME:-$HOME/secobserve}"
SCANNERS=ghcr.io/secobserve/secobserve-scanners:2026_11
ZIZMOR=ghcr.io/zizmorcore/zizmor:1.18.0
cd "$DIR"
mkdir -p repos out cache

failures=0
note() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

run_scanner() {
  local board="$1" entrypoint="$2" report="$3"; shift 3
  rm -f "out/$board/$report"
  SO_API_TOKEN="$(cat "tokens/$board.upload")" docker run --rm --network host --user "$(id -u):$(id -g)" \
    -v "$DIR/repos/$board:/src:ro" -v "$DIR/out/$board:/out" -v "$DIR/cache:/cache" \
    -e HOME=/tmp -e TRIVY_CACHE_DIR=/cache/trivy -e GITHUB_WORKSPACE=/out -e RUN_DIRECTORY=/src -e TARGET=. \
    -e REPORT_NAME="$report" -e SO_UPLOAD=true -e SO_API_BASE_URL=http://127.0.0.1:18301 \
    -e SO_API_TOKEN -e SO_PRODUCT_NAME="$board" -e SO_BRANCH_NAME=main \
    "$@" --entrypoint "/entrypoints/$entrypoint" "$SCANNERS" >"out/$board/$report.log" 2>&1 \
    && note "$board $report imported" && return
  # A clean Betterleaks run writes "[]", which no parser accepts. An empty SARIF
  # under the same file name still lets SecObserve resolve what was fixed.
  if [ "$(tr -d '[:space:]' <"out/$board/$report")" = "[]" ]; then
    printf '{"$schema":"https://json.schemastore.org/sarif-2.1.0.json","version":"2.1.0","runs":[{"tool":{"driver":{"name":"Betterleaks"}},"results":[]}]}' >"out/$board/$report"
    python3 soctl.py upload "$board" "out/$board/$report" "" && return
  fi
  note "$board $report FAILED (out/$board/$report.log)"
  failures=$((failures + 1))
}

scan_board() {
  local board="$1" repo="$2" src="$DIR/repos/$1"
  if [ -d "$src/.git" ]; then
    git -C "$src" fetch --quiet --depth 1 origin main && git -C "$src" reset --quiet --hard FETCH_HEAD
  else
    git clone --quiet --depth 1 --branch main "https://github.com/$repo.git" "$src"
  fi || { note "$board: cannot fetch $repo"; failures=$((failures + 1)); return; }
  mkdir -p "out/$board"
  note "$board at $(git -C "$src" rev-parse --short HEAD)"

  run_scanner "$board" entrypoint_semgrep.sh semgrep.sarif -e CONFIGURATION=p/default
  run_scanner "$board" entrypoint_trivy_filesystem.sh trivy-fs.json
  run_scanner "$board" entrypoint_trivy_config.sh trivy-config.sarif
  run_scanner "$board" entrypoint_betterleaks.sh betterleaks.json
  if [ -n "$(git -C "$src" ls-files '*.py')" ]; then
    run_scanner "$board" entrypoint_bandit.sh bandit.sarif -e "FURTHER_PARAMETERS=--skip B101"
  fi
  if [ -d "$src/.github/workflows" ]; then
    docker run --rm -v "$src:/src:ro" "$ZIZMOR" --offline --format sarif /src >"out/$board/zizmor.sarif" 2>"out/$board/zizmor.sarif.log"
    if python3 -c 'import json,sys; json.load(open(sys.argv[1]))["runs"]' "out/$board/zizmor.sarif" 2>/dev/null; then
      python3 soctl.py upload "$board" "out/$board/zizmor.sarif" "" || failures=$((failures + 1))
    else
      note "$board zizmor.sarif FAILED (out/$board/zizmor.sarif.log)"; failures=$((failures + 1))
    fi
  fi
}

[ -s repos.conf ] || { note "repos.conf is missing or empty"; exit 1; }
while read -r board repo || [ -n "${board:-}" ]; do
  case "${board:-#}" in \#*) continue ;; esac
  if [ "$#" -gt 0 ] && ! printf '%s\n' "$@" | grep -Fxq -- "$board"; then continue; fi
  scan_board "$board" "$repo"
done < repos.conf

note "done, $failures failure(s)"
exit $((failures > 0))

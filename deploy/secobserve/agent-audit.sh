#!/usr/bin/env bash
# Weekly agent audit, one repository per run in repos.conf order (round-robin).
# The timer fires nightly Sunday to Wednesday; with more than four repositories
# each one is audited less often than weekly, an accepted trade-off.
# Usage: agent-audit.sh [board]   (a board name skips the rotation)
set -euo pipefail

DIR="${SECOBSERVE_HOME:-$HOME/secobserve}"
export PATH="$HOME/.local/bin:$PATH"
cd "$DIR"
mapfile -t entries < <(grep -Ev '^\s*(#|$)' repos.conf)
[ "${#entries[@]}" -gt 0 ] || { echo "repos.conf is empty"; exit 0; }

if [ "$#" -gt 0 ]; then
  line="$(printf '%s\n' "${entries[@]}" | awk -v b="$1" '$1 == b' | head -1)"
  [ -n "$line" ] || { echo "board $1 is not in repos.conf" >&2; exit 1; }
else
  last="$(cat audit-rotation 2>/dev/null || echo -1)"
  next=$(( (last + 1) % ${#entries[@]} ))
  line="${entries[$next]}"
  echo "$next" > audit-rotation
fi
read -r board repo <<<"$line"

work="$DIR/audit-work/$board"
clean_work() { rm -rf "$work" 2>/dev/null || docker run --rm -v "$DIR/audit-work:/w" alpine:3.22 rm -rf "/w/$board"; }
clean_work
mkdir -p "$work" "out/$board"
git clone --quiet --depth 1 --branch main "https://github.com/$repo.git" "$work/repo"
sarif="$work/agent-audit.sarif"
echo "$(date -u +%FT%TZ) agent audit of $board at $(git -C "$work/repo" rev-parse --short HEAD)"

prompt="$(cat agent-audit.md)

SARIF output path: $sarif
FINDINGS for the coverage-check sub-agent: $sarif"

cd "$work/repo"
timeout 2h claude -p "$prompt" --setting-sources user --strict-mcp-config \
  --allowedTools "Read Glob Grep Write Edit Agent Task TodoWrite Bash(docker:*) Bash(docker compose:*) Bash(python3:*) Bash(pytest:*) Bash(git:*) Bash(ls:*) Bash(cat:*) Bash(mkdir:*) Bash(swift:*) Bash(npm:*) Bash(pnpm:*) Bash(uv:*)" \
  --output-format json </dev/null >"$DIR/out/$board/agent-audit.result.json"
cd "$DIR"

python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert "sarif" in d["$schema"] and d["version"] == "2.1.0"; d["runs"][0]["results"]' "$sarif"
cp "$sarif" "out/$board/agent-audit.sarif"
python3 soctl.py upload "$board" "out/$board/agent-audit.sarif" ""
clean_work

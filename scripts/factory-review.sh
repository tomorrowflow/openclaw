#!/usr/bin/env bash
# Trace each published factory card's review findings to the session edits that
# wrote the lines, as agentplay review docs the viewer shows in a session's
# Review tab.
#
#   factory-review.sh
#
# Exports the Workboard cards as the openclaw user and pipes them into
# `agentplay factory-review` on the host. It runs on the host, not in the
# agentplay container, because the review reads file contents with git: the
# container has no git, and the gateway's clone is readable only by openclaw.
# So it keeps one clone per PR repository under $FACTORY_REVIEW_ROOT, fetched
# each run, and reviews each repository's cards against its own clone. It
# writes only $AGENTPLAY_HOME/reviews/, which is safe beside the container's
# scan, and never writes to the board.
#
# Overrides (for fixtures): WORKBOARD_CARDS_CMD, AGENTPLAY_REVIEW_CMD,
# FACTORY_REVIEW_ROOT (folder of clones, default ~/factory-repos),
# FACTORY_REVIEW_REPO (owner/name: review only this repository). Output is
# appended to $FACTORY_REVIEW_LOG.
#
# A card whose commits are not in its clone (rewritten history) is reported
# by agentplay as `agentplay: card ...` and skipped. The run exits non-zero
# when a repository step fails (clone, fetch, an agentplay crash) or when
# agentplay skipped every card of a repository: agentplay reports gh failures
# (auth, rate limit, missing gh) the same way, so a full skip is an outage.
#
# Runs nightly at 03:15, after the 02:30 transcript pull and the 03:00 digest,
# from the systemd user timer in scripts/systemd/:
#
#   ln -sf ~/openclaw/scripts/systemd/factory-review.{service,timer} ~/.config/systemd/user/
#   systemctl --user enable --now factory-review.timer
set -euo pipefail

CARDS_CMD="${WORKBOARD_CARDS_CMD:-sudo -n -u openclaw -i openclaw workboard list --json}"
REVIEW_CMD="${AGENTPLAY_REVIEW_CMD:-env PYTHONPATH=$HOME/agentplay/python/src python3 -m agentplay factory-review}"
ROOT="${FACTORY_REVIEW_ROOT:-$HOME/factory-repos}"
ONLY_REPO="${FACTORY_REVIEW_REPO:-}"
LOG="${FACTORY_REVIEW_LOG:-$HOME/logs/factory-review.log}"

mkdir -p "$(dirname "$LOG")" "$ROOT"
exec >>"$LOG" 2>&1
echo "== review $(date -Is)"

# Word splitting of the command strings is intended: each is a command line.
# shellcheck disable=SC2086
cards="$($CARDS_CMD)"

# The PR URL is where agentplay reads it: the card, else its worktree handoff or rework.
pr_url='(.pullRequestUrl // .metadata.automation.target.worktree.handoff.pullRequestUrl // .metadata.automation.target.worktree.rework.pullRequestUrl // "")'
repo_of='capture("github.com/(?<r>[^/]+/[^/]+)/pull/") | .r'

if [ -n "$ONLY_REPO" ]; then
  repos="$ONLY_REPO"
else
  repos="$(jq -r ".cards[] | $pr_url | select(. != \"\") | $repo_of" <<<"$cards" | sort -u)"
fi

err="$(mktemp)"
trap 'rm -f "$err"' EXIT
failed=0
for repo in $repos; do
  clone="$ROOT/${repo##*/}"
  echo "-- $repo"
  if [ ! -d "$clone/.git" ] && ! git clone -q "https://github.com/$repo" "$clone"; then
    echo "clone failed: $repo"; failed=1; continue
  fi
  if ! git -C "$clone" fetch -q origin; then
    echo "fetch failed: $repo"; failed=1; continue
  fi
  repo_cards="$(jq -c --arg repo "$repo" \
    "{cards: [.cards[] | select(($pr_url | test(\"github.com/\" + \$repo + \"/pull/\")))]}" <<<"$cards")"
  rc=0
  # shellcheck disable=SC2086
  $REVIEW_CMD --cards - --repo-path "$clone" <<<"$repo_cards" 2>"$err" || rc=$?
  cat "$err"
  # agentplay exits 1 for cards it skipped; silence or any other stderr line is a crash.
  if [ "$rc" -ne 0 ] && { [ ! -s "$err" ] || grep -qv '^agentplay: card ' "$err"; }; then
    echo "review failed: $repo (exit $rc)"; failed=1
    continue
  fi
  total="$(jq '.cards | length' <<<"$repo_cards")"
  skipped="$(grep -c '^agentplay: card ' "$err" || true)"
  if [ "$total" -gt 0 ] && [ "$skipped" -ge "$total" ]; then
    echo "review failed: $repo (all $total cards skipped)"; failed=1
  fi
done

if [ "$failed" -ne 0 ]; then
  echo "review failed"
  exit 1
fi
echo "review ok"

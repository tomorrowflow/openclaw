#!/usr/bin/env bash
# Keep factory node satellites on the Gateway host's deployed OpenClaw build.
#
#   deploy-satellites.sh prepare-source  build the checked-out commit on source satellites
#   deploy-satellites.sh prepare         stage the installed build next to each running node
#   deploy-satellites.sh activate        switch each node to the staged build and restart it,
#                                        once no Workboard card is working on that node;
#                                        first runs `claude update` when the node's Claude
#                                        Code is older than the build requires
#   deploy-satellites.sh provision       apply the node profile (Claude settings, skills, tool checks)
#
# sync-and-deploy.sh starts `prepare-source` in the background before its own
# build (source satellites only need the commit), `prepare` once the new build
# is installed (the Gateway still serves the old one), and `activate` only
# after the cutover smoke passed, so a failed deploy never moves a satellite
# ahead of its Gateway. Satellites run in parallel within each phase. Failures
# are per satellite and never fail the Gateway deploy: the script reports them
# and exits 1, and the caller turns that into a warning.
#
# The node profile ($OPENCLAW_NODE_PROFILE_DIR, default
# ~/.config/openclaw-deploy/node-profile; see its README) is what every node
# user gets in ~/.claude: `provision` replaces settings.json with
# claude/settings.<linux|macos>.json, skills/ with claude/skills, and library/
# with claude/library (removed when the profile has none), then runs
# the profile's tools.manifest checks as the node user. claude/mcp/ holds MCP
# server launchers: provision installs them with secrets.env (rendered from
# $OPENCLAW_MCP_SECRETS, default ~/.config/openclaw-deploy/mcp-secrets.env, mode
# 600) as ~/.claude/mcp/ and registers each one as a user-scope server in
# ~/.claude.json; it installs the same pair for the openclaw user's agents in
# $OPENCLAW_GATEWAY_MCP_DIR. Settings env values of
# the form `workboard-secret:<board>/<NAME>` are resolved from the secrets store
# at provision time (see render_settings). A failed check installs
# nothing: the satellite reports a WARNING and the script exits 3 (or 1 if a
# satellite failed). It also copies claude/settings.<os>.json for both OSes to
# $OPENCLAW_NODE_RULES_DIR (default: the factory workspace's node-tool-rules/)
# as the openclaw user, so card drafting can see what each node may run.
#
# Satellites are listed one per line in $OPENCLAW_SATELLITES_FILE
# (default ~/.config/openclaw-deploy/satellites.conf), so adding a node needs no
# commit:
#
#   <node name> <kind> <target>
#   linux-factory-minisforum790   local-systemd  factory
#   linux-factory-minisforum3090  linux-tarball  frogger@minisforum3090
#
# Kinds:
#   local-systemd  a node on this host running the global CLI as <target> user;
#                  `activate` restarts it (prepare has nothing to stage).
#   linux-tarball  a Linux node reached over SSH (key auth, passwordless sudo)
#                  whose node user `factory` runs a CLI unpacked into
#                  ~/.local/lib/openclaw from a packed copy of the global install.
#   macos-source   a macOS node reached over SSH as its node user (<target> is
#                  factory@host). Its native addons differ, so it builds the same
#                  commit from a fork checkout in ~/factory/openclaw-src into
#                  ~/.local/openclaw (npm --prefix); its LaunchDaemon wrapper puts
#                  ~/.local/bin first on PATH. KeepAlive restarts the node.
set -euo pipefail

PHASE="${1:-}"
SATELLITES_FILE="${OPENCLAW_SATELLITES_FILE:-$HOME/.config/openclaw-deploy/satellites.conf}"
LOG_DIR="${OPENCLAW_SATELLITES_LOG_DIR:-$HOME/logs/satellites}"
PROFILE_DIR="${OPENCLAW_NODE_PROFILE_DIR:-$HOME/.config/openclaw-deploy/node-profile}"
NODE_RULES_DIR="${OPENCLAW_NODE_RULES_DIR:-/home/openclaw/.openclaw/workspace/factory/node-tool-rules}"
MCP_SECRETS="${OPENCLAW_MCP_SECRETS:-$HOME/.config/openclaw-deploy/mcp-secrets.env}"
# Outside ~/.openclaw: Doctor captures copy the state dir, secrets.env included.
GATEWAY_MCP_DIR="${OPENCLAW_GATEWAY_MCP_DIR:-/home/openclaw/.config/factory-mcp}"
NODE_USER=factory
GLOBAL_ROOT="$(npm root -g)/openclaw"
# activate restarts the node process, which takes the Claude session or verifier
# exec of any Workboard card working on that node with it (IOS-A85's verifier
# died mid-xcodebuild on 2026-11-07). Each satellite's activate therefore holds
# while a card targets that node, up to this many seconds, then fails on its own
# so the deploy's satellite warning names the node. sync-and-deploy.sh forwards
# its --allow-running-tickets as OPENCLAW_ALLOW_RUNNING_TICKETS=1.
ALLOW_RUNNING_TICKETS="${OPENCLAW_ALLOW_RUNNING_TICKETS:-0}"
BUSY_WAIT_SECONDS="${OPENCLAW_SATELLITE_BUSY_WAIT_SECONDS:-3600}"
# The Mac build stays silent for minutes (output goes to /dev/null), and an idle
# session dropped mid-build ("client_loop: send disconnect: Broken pipe").
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=6)

[[ "$PHASE" == prepare-source || "$PHASE" == prepare || "$PHASE" == activate || "$PHASE" == provision ]] || {
  echo "usage: $(basename "$0") prepare-source|prepare|activate|provision" >&2
  exit 2
}
if [[ ! -f "$SATELLITES_FILE" ]]; then
  echo "[satellites] no $SATELLITES_FILE; nothing to do"
  exit 0
fi
mkdir -p "$LOG_DIR"

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORK_REMOTE_URL="$(git -C "$REPO_DIR" remote get-url origin)"
# The build identity every satellite must end up on: the commit about to be
# built for prepare-source, otherwise the installed CLI's short sha.
if [[ "$PHASE" == provision ]]; then
  # The profile is independent of the build; a broken global CLI must not block it.
  SHA=profile
elif [[ "$PHASE" == prepare-source ]]; then
  SHA=$(git -C "$REPO_DIR" rev-parse HEAD)
else
  SHA=$(cd /tmp && "$GLOBAL_ROOT/openclaw.mjs" --version | grep -o '([0-9a-f]*)' | tr -d '()')
fi
[[ -n "$SHA" ]] || { echo "[satellites] cannot read the build sha" >&2; exit 1; }
TARBALL="$HOME/openclaw-cli-$SHA.tar.zst"

# Node tickets refuse a Claude Code older than the build's managed-input floor
# (extensions/anthropic/cli-managed-runtime.ts), so read it from the installed
# build instead of keeping a second copy here.
CLAUDE_MIN=""
if [[ "$PHASE" == activate || "$PHASE" == provision ]]; then
  CLAUDE_MIN=$(grep -rhoE 'requires Claude Code [0-9]+\.[0-9]+\.[0-9]+ or newer' "$GLOBAL_ROOT/dist/extensions/anthropic" 2>/dev/null \
    | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | sort -V | tail -1 || true)
  [[ -n "$CLAUDE_MIN" ]] || echo "[satellites] WARNING — no Claude Code minimum found in $GLOBAL_ROOT/dist/extensions/anthropic; skipping the node claude version check"
fi
# Prepended to node-user scripts: claude_at_least is true when the node's
# claude reports CLAUDE_MIN or newer, or when there is no minimum to meet.
read -r -d '' CLAUDE_VERSION_FNS <<'SCRIPT' || true
claude_version() { claude --version 2>/dev/null | sed -nE 's/^([0-9]+\.[0-9]+\.[0-9]+) \(Claude Code\)$/\1/p'; }
claude_at_least() {
  [ -z "$CLAUDE_MIN" ] && return 0
  v=$(claude_version)
  [ -n "$v" ] && awk -v v="$v" -v m="$CLAUDE_MIN" 'BEGIN{split(v,a,".");split(m,b,".");for(i=1;i<=3;i++)if(a[i]+0!=b[i]+0)exit !(a[i]+0>b[i]+0);exit 0}'
}
SCRIPT
CLAUDE_PRELUDE="CLAUDE_MIN=$CLAUDE_MIN
$CLAUDE_VERSION_FNS"

# Runs before the node restart: the node host resolves the claude binary once
# at startup, so the restart is what picks up an updated one.
read -r -d '' ENSURE_CLAUDE_SCRIPT <<'SCRIPT' || true
if ! claude_at_least; then
  echo "claude $(claude_version || true) is below $CLAUDE_MIN; running claude update"
  perl -e 'alarm shift; exec @ARGV' 300 claude update </dev/null || true
fi
if claude_at_least; then
  [ -z "$CLAUDE_MIN" ] || echo "claude $(claude_version) >= $CLAUDE_MIN"
else
  echo "claude $(claude_version || true) is still below $CLAUDE_MIN after claude update; the node keeps its old build" >&2
  false
fi
SCRIPT

# as_node_user <target> <script>: run a bash script as the node user, locally
# or on <user@host>, with its systemd user bus.
as_node_user() {
  local target="$1" script="$2"
  local wrapped="U=\$(id -u $NODE_USER); sudo -u $NODE_USER env XDG_RUNTIME_DIR=/run/user/\$U DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/\$U/bus bash -lc $(printf '%q' "$script")"
  if [[ "$target" == *@* ]]; then
    "${SSH[@]}" "$target" "$wrapped"
  else
    bash -c "$wrapped"
  fi
}

# as_mac <target> <script>: run a bash script as the macOS node user over SSH,
# with the PATH its LaunchDaemon wrapper uses.
as_mac() {
  "${SSH[@]}" "$1" bash -s <<<"set -euo pipefail
export PATH=\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
$2"
}

prepare-source_one() {
  local name="$1" kind="$2" target="$3"
  [[ "$kind" == macos-source ]] || { echo "nothing to build ($kind)"; return 0; }
  # Staged beside the running install; the node keeps its files until activate.
  as_mac "$target" "
    SRC=\$HOME/factory/openclaw-src
    # Shallow: the fork's full history is many GB; the build needs one commit.
    [ -d \$SRC/.git ] || git init --quiet \$SRC
    cd \$SRC
    # Each fetch would start git's background auto-maintenance repack, which
    # release-stale-dist-lock.mjs then reports as a live process in the tree.
    git config maintenance.auto false
    git config gc.auto 0
    # One retry: a shallow fetch cut off mid-transfer fails with
    # \"fetch-pack: invalid index-pack output\" and has always worked on the next deploy.
    git fetch --quiet --depth 1 $FORK_REMOTE_URL $SHA || git fetch --quiet --depth 1 $FORK_REMOTE_URL $SHA
    git checkout --quiet --force --detach FETCH_HEAD
    corepack pnpm install --frozen-lockfile --reporter=silent
    # A killed deploy leaves the build lock behind on this node too.
    node scripts/release-stale-dist-lock.mjs
    # Like the host deploy build: the node runs JS only, and the declaration
    # pass carries the published plugin-SDK size budget that fork additions exceed.
    OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=1 corepack pnpm build >/dev/null
    node scripts/prepare-global-install-package-json.mjs
    trap 'node scripts/prepare-global-install-package-json.mjs --restore' EXIT
    rm -rf \$HOME/.local/openclaw.next
    npm i -g . --install-links --prefix \$HOME/.local/openclaw.next --silent
    # npm on macOS leaves the dependencies of upstream's bundled @homebridge/ciao
    # (debug, ms, fast-deep-equal) as empty folders; Linux installs of the same
    # commit are complete. Fill them from this checkout's tree, the versions the
    # build used, and refuse a build that still has an empty package.
    N=\$HOME/.local/openclaw.next/lib/node_modules/openclaw/node_modules
    empty_packages() { find \$N -mindepth 1 -maxdepth 1 -type d -empty ! -name '.*'; find \$N/@* -mindepth 1 -maxdepth 1 -type d -empty 2>/dev/null; }
    for d in \$(empty_packages); do cp -RL node_modules/.pnpm/node_modules/\${d#\$N/}/. \$d/; done
    if [ -n \"\$(empty_packages)\" ]; then echo \"empty packages in the staged install: \$(empty_packages)\" >&2; exit 1; fi
    echo $SHA > \$HOME/.local/openclaw.next/lib/node_modules/openclaw/.satellite-sha"
  echo "built ${SHA:0:12} on ${target#*@}"
}

pack_tarball() {
  [[ -f "$TARBALL" ]] && return 0
  tar -I 'zstd -T0 -3' -cf "$TARBALL.partial" -C "$(dirname "$GLOBAL_ROOT")" openclaw
  mv "$TARBALL.partial" "$TARBALL"
  find "$HOME" -maxdepth 1 -name 'openclaw-cli-*.tar.zst' ! -name "openclaw-cli-$SHA.tar.zst" -delete
}

prepare_one() {
  local name="$1" kind="$2" target="$3"
  case "$kind" in
    local-systemd) echo "nothing to stage (global CLI)" ;;
    macos-source) echo "staged by prepare-source" ;;
    linux-tarball)
      scp -q -o BatchMode=yes -o ConnectTimeout=10 "$TARBALL" "$target:/tmp/openclaw-cli-$SHA.tar.zst"
      "${SSH[@]}" "$target" "sudo chown $NODE_USER: /tmp/openclaw-cli-$SHA.tar.zst"
      # Staged beside the running CLI; the running node keeps its files until activate.
      as_node_user "$target" "
        set -euo pipefail
        cd ~/.local/lib
        rm -rf openclaw.next openclaw.next.tmp && mkdir openclaw.next.tmp
        tar -I zstd -xf /tmp/openclaw-cli-$SHA.tar.zst -C openclaw.next.tmp
        rm -f /tmp/openclaw-cli-$SHA.tar.zst
        mv openclaw.next.tmp/openclaw openclaw.next && rmdir openclaw.next.tmp
        echo $SHA > openclaw.next/.satellite-sha"
      echo "staged $SHA on ${target#*@}"
      ;;
    *) echo "unknown kind $kind" >&2; return 1 ;;
  esac
}

# The node must come back on the new build: service active and CLI reporting SHA.
check_node() {
  local target="$1"
  as_node_user "$target" "
    sleep 3
    systemctl --user is-active --quiet openclaw-node
    openclaw --version | grep -q '($SHA)'"
}

# The macOS node has no unit to query, and its KeepAlive restarts a node that
# crashes at startup, so a live process proves nothing: require the node user's
# own process to keep its pid for 15s. Other users run nodes on the same Mac.
check_mac_node() {
  as_mac "$1" "
    sleep 5
    pid=\$(pgrep -u \$(id -u) -f 'openclaw node run' | head -1)
    [ -n \"\$pid\" ]
    sleep 15
    kill -0 \$pid
    openclaw --version | grep -q '($SHA)'"
}

oc_openclaw() {
  (cd /tmp && sudo -n -u openclaw openclaw "$@")
}
# shellcheck source=lib/workboard-cards.sh
source "$REPO_DIR/scripts/lib/workboard-cards.sh"

# Prints the Workboard node tickets working on the node named <name>, one per
# line: running, or verifying (the verifier execs on the card's node too).
# Empty when there are none; fails when the board or the node list cannot be
# read, or when <name> is not a paired node's display name.
list_busy_node_tickets() {
  local name="$1" node_id cards
  node_id="$(oc_openclaw nodes list --json 2>/dev/null \
    | jq -er --arg name "$name" '.paired[] | select(.displayName == $name) | .nodeId')" || return 1
  cards="$(list_all_workboard_cards)" || return 1
  jq -er --arg id "$node_id" '[.cards[]
      | select(.metadata.automation.target.kind == "node-claude")
      | select(.metadata.automation.target.nodeId == $id)
      | select(.metadata.archivedAt == null)
      | select(.status == "running" or any(.sessions[]?; .state == "running"))
      | "    \(.id)  \(.title)"] | join("\n")' <<<"$cards"
}

# Holds <name>'s activate until no card works on that node. A ticket starting in
# the seconds between the last check and the restart is accepted. An unreadable
# board only warns: the deploy must still be able to repair a broken host.
wait_for_idle_node() {
  local name="$1" busy shown="" deadline=$((SECONDS + BUSY_WAIT_SECONDS))
  [[ "$ALLOW_RUNNING_TICKETS" != 1 ]] || { echo "running node ticket guard skipped (OPENCLAW_ALLOW_RUNNING_TICKETS=1)"; return 0; }
  while true; do
    if ! busy="$(list_busy_node_tickets "$name")"; then
      echo "could not list $name's node tickets (Gateway down, workboard plugin absent, or not a paired node) — activating without the check"
      return 0
    fi
    [[ -n "$busy" ]] || { echo "no node ticket working on $name"; return 0; }
    if [[ "$busy" != "$shown" ]]; then
      echo "holding activate; the restart would kill these node tickets:"
      echo "$busy"
      shown="$busy"
    fi
    if ((SECONDS >= deadline)); then
      echo "node tickets still busy after $((BUSY_WAIT_SECONDS / 60)) min; $name stays on its old build — rerun $(basename "$0") activate once they finish" >&2
      return 1
    fi
    sleep 30
  done
}

activate_one() {
  local name="$1" kind="$2" target="$3"
  wait_for_idle_node "$name"
  if [[ "$kind" == macos-source ]]; then
    as_mac "$target" "$CLAUDE_PRELUDE
$ENSURE_CLAUDE_SCRIPT"
  else
    as_node_user "$target" "set -euo pipefail
$CLAUDE_PRELUDE
$ENSURE_CLAUDE_SCRIPT"
  fi
  case "$kind" in
    macos-source)
      as_mac "$target" "
        cd \$HOME/.local
        staged=\$(cat openclaw.next/lib/node_modules/openclaw/.satellite-sha 2>/dev/null || true)
        live=\$(cat openclaw/lib/node_modules/openclaw/.satellite-sha 2>/dev/null || true)
        if [ ! -d openclaw.next ] && [ \"\${live#$SHA}\" != \"\$live\" ]; then
          : already on $SHA
        elif [ -n \"\$staged\" ] && [ \"\${staged#$SHA}\" != \"\$staged\" ]; then
          rm -rf openclaw.old
          if [ -d openclaw ]; then mv openclaw openclaw.old; fi
          mv openclaw.next openclaw
          mkdir -p bin
          ln -sfn ../openclaw/lib/node_modules/openclaw/openclaw.mjs bin/openclaw
        else
          echo 'no staged $SHA build' >&2
          false
        fi
        pkill -f 'openclaw node run' || true"
      if check_mac_node "$target"; then
        as_mac "$target" "rm -rf \$HOME/.local/openclaw.old"
      else
        echo "new build did not come up; rolling back" >&2
        as_mac "$target" "
          cd \$HOME/.local
          if [ -d openclaw.old ]; then rm -rf openclaw && mv openclaw.old openclaw; fi
          pkill -f 'openclaw node run' || true" || true
        return 1
      fi
      ;;
    local-systemd)
      # No rollback here: this node shares the Gateway's global install, which
      # the deploy already moved forward; a failure surfaces as a satellite
      # warning and is fixed by the deploy's own rollback or a redeploy.
      as_node_user "$target" "systemctl --user restart openclaw-node"
      check_node "$target"
      ;;
    linux-tarball)
      # No `exit` in these scripts: a login shell's exit builtin runs
      # ~/.bash_logout, whose clear_console fails without a terminal.
      as_node_user "$target" "
        set -euo pipefail
        cd ~/.local/lib
        if [ -f openclaw/.satellite-sha ] && [ \"\$(cat openclaw/.satellite-sha)\" = $SHA ] && [ ! -d openclaw.next ]; then
          : already on $SHA
        elif [ \"\$(cat openclaw.next/.satellite-sha 2>/dev/null)\" = $SHA ]; then
          rm -rf openclaw.old
          if [ -d openclaw ]; then mv openclaw openclaw.old; fi
          mv openclaw.next openclaw
          ln -sfn ../lib/openclaw/openclaw.mjs ~/.local/bin/openclaw
        else
          echo 'no staged $SHA build' >&2
          false
        fi
        # A failed restart is judged by check_node below, which rolls back.
        systemctl --user restart openclaw-node || true"
      if check_node "$target"; then
        as_node_user "$target" "rm -rf ~/.local/lib/openclaw.old"
      else
        echo "new build did not come up; rolling back" >&2
        as_node_user "$target" "
          cd ~/.local/lib
          if [ -d openclaw.old ]; then rm -rf openclaw && mv openclaw.old openclaw; fi
          systemctl --user restart openclaw-node" || true
        return 1
      fi
      ;;
    *) echo "unknown kind $kind" >&2; return 1 ;;
  esac
  # Gateway view: the reconnected node still offers ticket runs.
  local described=""
  for _ in 1 2 3 4 5 6; do
    described=$(cd /tmp && sudo -n -u openclaw openclaw nodes describe --node "$name" 2>&1 || true)
    grep -q 'agent.cli.claude.run.v1' <<<"$described" && return 0
    sleep 5
  done
  echo "Gateway does not see agent.cli.claude.run.v1 on $name" >&2
  return 1
}

# Runs as the node user after the profile tarball landed in its ~/.cache (not a
# shared /tmp name another user could pre-create); the caller prepends OS.
# No `exit`: see activate_one.
read -r -d '' PROVISION_SCRIPT <<'SCRIPT' || true
PAYLOAD=~/.cache/openclaw-node-profile.tar
stage=$(mktemp -d)
tar -xf "$PAYLOAD" -C "$stage"
rm -f "$PAYLOAD"
mkdir -p ~/.claude
new="$stage/claude/settings.$OS.json"
if [ -f ~/.claude/settings.json ] && ! cmp -s "$new" ~/.claude/settings.json; then
  cp -p ~/.claude/settings.json ~/.claude/settings.json.bak-"$(date +%Y%m%d%H%M%S)"
fi
cp "$new" ~/.claude/settings.json.next
mv ~/.claude/settings.json.next ~/.claude/settings.json
rm -rf ~/.claude/skills.next
cp -R "$stage/claude/skills" ~/.claude/skills.next
rm -rf ~/.claude/skills
mv ~/.claude/skills.next ~/.claude/skills
# library/ holds skills a brief names by path; outside skills/ they cost no listing line.
rm -rf ~/.claude/library.next
[ -d "$stage/claude/library" ] && cp -R "$stage/claude/library" ~/.claude/library.next
rm -rf ~/.claude/library
[ -d ~/.claude/library.next ] && mv ~/.claude/library.next ~/.claude/library
# MCP launchers replace ~/.claude/mcp as a whole (removed when the profile has
# none); ~/.claude.json keeps one user-scope server per launcher and loses the
# ones the profile dropped. A Claude session running meanwhile may write back
# its older copy of ~/.claude.json; the next provision restores the servers.
rm -rf ~/.claude/mcp.next
if [ -d "$stage/claude/mcp" ]; then
  cp -R "$stage/claude/mcp" ~/.claude/mcp.next
  chmod 700 ~/.claude/mcp.next
  chmod 600 ~/.claude/mcp.next/secrets.env
fi
rm -rf ~/.claude/mcp
[ -d ~/.claude/mcp.next ] && mv ~/.claude/mcp.next ~/.claude/mcp
python3 - <<'PY' || echo "WARNING: MCP servers not registered in ~/.claude.json"
import json, os
home = os.path.expanduser("~")
launchers = os.path.join(home, ".claude", "mcp")
path = os.path.join(home, ".claude.json")
config = json.load(open(path)) if os.path.exists(path) else {}
servers = {k: v for k, v in config.get("mcpServers", {}).items()
           if not str(v.get("command", "")).startswith(launchers + os.sep)}
if os.path.isdir(launchers):
    for name in sorted(os.listdir(launchers)):
        if name != "secrets.env":
            servers[name] = {"type": "stdio", "command": os.path.join(launchers, name), "args": [], "env": {}}
config["mcpServers"] = servers
with os.fdopen(os.open(path + ".next", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
    json.dump(config, f, indent=2)
os.replace(path + ".next", path)
PY
# Rootless Docker listens on the user socket when no docker context names it.
if [ -z "${DOCKER_HOST:-}" ] && [ -S "${XDG_RUNTIME_DIR:-/nonexistent}/docker.sock" ]; then
  export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
fi
missing=""
while IFS='|' read -r tool_os label check; do
  [ "$tool_os" = "$OS" ] || continue
  bash -c "$check" </dev/null >/dev/null 2>&1 || missing="$missing, $label"
done <"$stage/tools.manifest"
rm -rf "$stage"
claude_at_least || missing="$missing, claude>=$CLAUDE_MIN (found $(claude_version || true); deploy activate runs claude update)"
echo "settings.$OS.json, skills: $(ls ~/.claude/skills | tr '\n' ' ')library: $(ls ~/.claude/library 2>/dev/null | tr '\n' ' ')mcp: $(ls ~/.claude/mcp 2>/dev/null | grep -v '^secrets.env$' | tr '\n' ' ')"
if [ -n "$missing" ]; then
  echo "missing tools: ${missing#, }"
fi
SCRIPT

provision_one() {
  local name="$1" kind="$2" target="$3" os=linux
  [[ "$kind" == macos-source ]] && os=macos
  local pack=(tar -cf - -C "$RENDERED_DIR" "claude/settings.$os.json" -C "$PROFILE_DIR" claude/skills tools.manifest)
  [[ -d "$PROFILE_DIR/claude/library" ]] && pack+=(claude/library)
  [[ -d "$PROFILE_DIR/claude/mcp" ]] && pack+=(-C "$RENDERED_DIR" claude/mcp)
  local land='umask 077 && mkdir -p ~/.cache && cat > ~/.cache/openclaw-node-profile.tar'
  local script="OS=$os
$CLAUDE_PRELUDE
$PROVISION_SCRIPT"
  case "$kind" in
    local-systemd)
      "${pack[@]}" | sudo -H -u "$NODE_USER" sh -c "$land"
      as_node_user "$target" "set -euo pipefail; $script"
      ;;
    linux-tarball)
      "${pack[@]}" | "${SSH[@]}" "$target" "sudo -H -u $NODE_USER sh -c $(printf '%q' "$land")"
      as_node_user "$target" "set -euo pipefail; $script"
      ;;
    macos-source)
      "${pack[@]}" | "${SSH[@]}" "$target" "$land"
      as_mac "$target" "$script"
      ;;
    *) echo "unknown kind $kind" >&2; return 1 ;;
  esac
}

if [[ "$PHASE" == provision && ! -f "$PROFILE_DIR/tools.manifest" ]]; then
  echo "[satellites] no node profile at $PROFILE_DIR" >&2
  exit 1
fi

# Card drafters (the openclaw user) can't read this profile, so provision also
# publishes each OS's tool rules into the factory workspace, where the drafting
# skill checks Proof: commands against them. Best effort: nodes still provision.
publish_node_rules() {
  sudo -n -u openclaw mkdir -p "$NODE_RULES_DIR" || return 1
  local os
  for os in linux macos; do
    sudo -n -u openclaw tee "$NODE_RULES_DIR/settings.$os.json" >/dev/null <"$PROFILE_DIR/claude/settings.$os.json" || return 1
  done
}
# A settings env value `workboard-secret:<board>/<NAME>` names a secrets-store
# entry that board lists under orchestration.secrets. The profile and the
# published tool rules keep the reference; only the copy sent to the nodes
# carries the value, resolved through the Gateway's admin-gated reveal. An
# unresolved reference stops provision before any node changes, so nodes keep
# their previous settings.
REVEAL_CMD="${OPENCLAW_PROVISION_REVEAL_CMD:-sudo -n -u openclaw -H openclaw gateway call workboard.boards.revealSecret --json --params}"
render_settings() {
  local os ref board secret value src out
  mkdir -p "$RENDERED_DIR/claude"
  for os in linux macos; do
    src="$PROFILE_DIR/claude/settings.$os.json"
    out="$RENDERED_DIR/claude/settings.$os.json"
    cp "$src" "$out"
    while read -r ref; do
      [[ -n "$ref" ]] || continue
      board="${ref#workboard-secret:}"
      secret="${board#*/}"
      board="${board%%/*}"
      if ! value=$($REVEAL_CMD "$(jq -nc --arg b "$board" --arg n "$secret" '{boardId: $b, name: $n}')" </dev/null | jq -er '.value'); then
        echo "[satellites] provision: could not resolve $ref; is $secret in the store and in board $board's orchestration.secrets?" >&2
        return 1
      fi
      # Passed through the environment, not argv, so the value never shows in ps.
      REF="$ref" VALUE="$value" jq '.env |= with_entries(if .value == env.REF then .value = env.VALUE else . end)' "$out" >"$out.next"
      mv "$out.next" "$out"
    done < <(jq -r '.env // {} | .[] | select(type == "string" and startswith("workboard-secret:"))' "$src" | sort -u)
  done
}

# The launchers go out with the operator's MCP keys beside them. A missing key
# file sends an empty one: keyless servers still start, the rest name the key.
render_mcp() {
  [[ -d "$PROFILE_DIR/claude/mcp" ]] || return 0
  cp -R "$PROFILE_DIR/claude/mcp" "$RENDERED_DIR/claude/mcp"
  if [[ -f "$MCP_SECRETS" ]]; then
    cp "$MCP_SECRETS" "$RENDERED_DIR/claude/mcp/secrets.env"
  else
    echo "[satellites] provision: no $MCP_SECRETS; MCP servers start without keys" >&2
    : >"$RENDERED_DIR/claude/mcp/secrets.env"
  fi
  chmod 600 "$RENDERED_DIR/claude/mcp/secrets.env"
}
# The Gateway's agents run the same launchers as the openclaw user; mcp.servers
# names them by path, so this only refreshes what they start.
publish_gateway_mcp() {
  [[ -d "$RENDERED_DIR/claude/mcp" ]] || return 0
  tar -cf - -C "$RENDERED_DIR/claude" mcp | sudo -n -u openclaw sh -c "
    set -e; umask 077; rm -rf '$GATEWAY_MCP_DIR.next'; mkdir -p '$GATEWAY_MCP_DIR.next'
    tar -xf - -C '$GATEWAY_MCP_DIR.next' --strip-components=1
    rm -rf '$GATEWAY_MCP_DIR'; mv '$GATEWAY_MCP_DIR.next' '$GATEWAY_MCP_DIR'"
}

if [[ "$PHASE" == provision ]]; then
  RENDERED_DIR=$(mktemp -d)
  trap 'rm -rf "$RENDERED_DIR"' EXIT
  render_settings || exit 1
  render_mcp
  if publish_gateway_mcp; then
    echo "[satellites] provision: Gateway MCP launchers installed in $GATEWAY_MCP_DIR"
  else
    echo "[satellites] provision: WARNING — could not install Gateway MCP launchers in $GATEWAY_MCP_DIR"
  fi
  if publish_node_rules; then
    echo "[satellites] provision: node tool rules published to $NODE_RULES_DIR"
  else
    echo "[satellites] provision: WARNING — could not publish node tool rules to $NODE_RULES_DIR"
  fi
fi

if [[ "$PHASE" == prepare ]] && grep -qE '^[^#[:space:]]+[[:space:]]+linux-tarball' "$SATELLITES_FILE"; then
  pack_tarball
fi

declare -A PIDS=()
while read -r name kind target _; do
  [[ -z "${name:-}" || "$name" == \#* ]] && continue
  log="$LOG_DIR/$name.$PHASE.log"
  # </dev/null: ssh would otherwise read the rest of the satellites file.
  ( set -euo pipefail; echo "== $PHASE $name ($kind $target) → $SHA  $(date)"; "${PHASE}_one" "$name" "$kind" "$target" ) </dev/null >"$log" 2>&1 &
  PIDS[$name]=$!
done <"$SATELLITES_FILE"

FAILED=()
WARNED=()
for name in "${!PIDS[@]}"; do
  rc=0
  wait "${PIDS[$name]}" || rc=$?
  log="$LOG_DIR/$name.$PHASE.log"
  if ((rc == 0)) && grep -q '^missing tools:' "$log"; then
    WARNED+=("$name")
    echo "[satellites] $PHASE $name: WARNING — $(tail -1 "$log")"
  elif ((rc == 0)); then
    echo "[satellites] $PHASE $name: ok"
  else
    FAILED+=("$name")
    echo "[satellites] $PHASE $name: FAILED — $(tail -1 "$log")"
  fi
done
if ((${#FAILED[@]})); then
  echo "[satellites] $PHASE failed for: ${FAILED[*]} (logs: $LOG_DIR)"
  exit 1
fi
if ((${#WARNED[@]})); then
  echo "[satellites] $PHASE warnings for: ${WARNED[*]} (logs: $LOG_DIR)"
  exit 3
fi

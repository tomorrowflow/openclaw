# Workboard reads for the host deploy scripts. Sourced; the caller defines
# oc_openclaw (the openclaw CLI as the gateway's user).

# Prints {"cards":[...]} with every card on every board. workboard.cards.list
# returns one page (100 cards) and a nextCursor, so a guard that reads only the
# first page misses cards further down: on 2026-11-28 a deploy restart aborted
# a running lindra ticket that sat on page 2. Fails when any page is unreadable.
list_all_workboard_cards() {
  local pages_file params='{}' page cursor pages=0 rc=0
  pages_file="$(mktemp)" || return 1
  while :; do
    page="$(oc_openclaw gateway call workboard.cards.list --json --params "$params" 2>/dev/null)" &&
      jq -e '.cards | type == "array"' >/dev/null <<<"$page" || { rc=1; break; }
    printf '%s\n' "$page" >>"$pages_file"
    cursor="$(jq -c '.nextCursor // empty' <<<"$page")"
    [ -n "$cursor" ] || break
    pages=$((pages + 1))
    # A cursor that never ends would hang the deploy; 200 pages is 20,000 cards.
    [ "$pages" -lt 200 ] || { rc=1; break; }
    params="$(jq -nc --argjson after "$cursor" '{after: $after}')"
  done
  [ "$rc" -ne 0 ] || jq -sc '{cards: map(.cards) | add}' "$pages_file" || rc=1
  rm -f "$pages_file"
  return "$rc"
}

# Reads {"cards":[...]} on stdin and prints the node tickets a build or restart
# would hurt, one "    <id>  <title>" line each: running, or with a running
# session (a verifier in review). Pass a node id to keep only that node's cards.
# An open grill session does not count: it is a dev conversation on the
# Gateway waiting for the operator, with no node work, and it can stay open for
# days (VD-2.00 held the 2026-12-26 deploy for over an hour).
select_busy_node_tickets() {
  jq -er --arg node "${1:-}" '[.cards[]
      | select(.metadata.automation.target.kind == "node-claude")
      | select($node == "" or .metadata.automation.target.nodeId == $node)
      | select(.metadata.archivedAt == null)
      | select(.status == "running"
          or any(.sessions[]?; .state == "running" and .role != "grill"))
      | "    \(.id)  \(.title)"] | join("\n")'
}

# Holds node-ticket starts on the Workboard for two hours, or releases the
# hold. While it lasts every start queues instead of running, so no ticket
# starts into the build or the cutover restart; it expires by itself if the
# deploy dies without releasing it. Fails when the Gateway does not answer;
# the release tries three times, 10 s apart, since a Gateway that just
# restarted may not answer yet and a missed release holds the board for hours.
hold_node_ticket_starts() {
  local until=$((($(date +%s) + 7200) * 1000))
  oc_openclaw gateway call workboard.starts.hold --json --params "{\"until\":$until}" \
    </dev/null >/dev/null 2>&1
}

release_node_ticket_starts() {
  local attempt
  for attempt in 1 2 3; do
    [ "$attempt" -eq 1 ] || sleep 10
    oc_openclaw gateway call workboard.starts.release --json --params '{}' </dev/null >/dev/null 2>&1 &&
      return 0
  done
  return 1
}

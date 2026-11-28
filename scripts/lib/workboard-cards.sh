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

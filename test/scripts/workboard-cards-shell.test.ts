import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const HELPER = resolve("scripts/lib/workboard-cards.sh");

// The stub stands in for `openclaw gateway call workboard.cards.list`: it answers
// from the --params it receives, so the test sees which pages the helper asked for.
function listAllCards(stub: string) {
  const script = `
    oc_openclaw() {
      local params="\${@: -1}"
      ${stub}
    }
    source "$HELPER"
    list_all_workboard_cards
  `;
  return spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, HELPER },
  });
}

describe("list_all_workboard_cards", () => {
  it("returns the cards of every page, following nextCursor", () => {
    const result = listAllCards(`
      case "$params" in
        '{}') echo '{"cards":[{"id":"a"}],"nextCursor":{"id":"a"}}' ;;
        '{"after":{"id":"a"}}') echo '{"cards":[{"id":"b"}]}' ;;
        *) return 1 ;;
      esac
    `);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ cards: [{ id: "a" }, { id: "b" }] });
  });

  it("fails when a later page cannot be read", () => {
    const result = listAllCards(`
      case "$params" in
        '{}') echo '{"cards":[{"id":"a"}],"nextCursor":{"id":"a"}}' ;;
        *) return 1 ;;
      esac
    `);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  });
});

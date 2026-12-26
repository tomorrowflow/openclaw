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
    expect(JSON.parse(result.stdout)).toEqual({
      cards: [{ id: "a" }, { id: "b" }],
    });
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

function selectBusy(cards: unknown[], node = "") {
  return spawnSync("bash", ["-c", 'source "$HELPER"; select_busy_node_tickets "$NODE"'], {
    encoding: "utf8",
    input: JSON.stringify({ cards }),
    env: { ...process.env, HELPER, NODE: node },
  });
}

function nodeCard(id: string, fields: Record<string, unknown>, nodeId = "n1") {
  return {
    id,
    title: id,
    status: "review",
    metadata: { automation: { target: { kind: "node-claude", nodeId } } },
    ...fields,
  };
}

describe("select_busy_node_tickets", () => {
  it("counts running tickets and running verifiers but not an open grill", () => {
    const result = selectBusy([
      nodeCard("running", { status: "running" }),
      nodeCard("verifying", {
        sessions: [{ role: "verifier", state: "running" }],
      }),
      nodeCard("grilling", {
        sessions: [
          { role: "implementer", state: "finished" },
          { role: "grill", state: "running" },
        ],
      }),
      nodeCard("idle", {
        sessions: [{ role: "implementer", state: "finished" }],
      }),
    ]);
    expect(result.status).toBe(0);
    expect(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => line.trim()),
    ).toEqual(["running  running", "verifying  verifying"]);
  });

  it("keeps only the given node's tickets", () => {
    const result = selectBusy(
      [nodeCard("here", { status: "running" }), nodeCard("there", { status: "running" }, "n2")],
      "n1",
    );
    expect(result.stdout.trim()).toBe("here  here");
  });
});

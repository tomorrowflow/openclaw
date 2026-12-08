// Workboard tests cover agents naming a card by its key instead of its id.
import { describe, expect, it } from "vitest";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";
import { readPayload } from "./tools.test-support.js";

async function keyedBoard() {
  const store = createWorkboardSqliteTestStore();
  await store.upsertBoard({ id: "glovebox", name: "Glovebox", orchestration: { key: "GLB" } });
  const tools = new Map(
    createWorkboardTools({ store, context: { agentId: "chef" } }).map((tool) => [tool.name, tool]),
  );
  const run = (name: string, params: Record<string, unknown>) =>
    tools.get(name)?.execute(`${name}-call`, params);
  return { store, run };
}

describe("card keys in card tools", () => {
  it("comments on and moves a card named by its key", async () => {
    const { store, run } = await keyedBoard();
    const card = await store.create({
      boardId: "glovebox",
      title: "Bandit B324",
      status: "review",
    });
    expect(card.title).toBe("[GLB-1.01] Bandit B324");

    await run("workboard_comment", { id: "glb-1.01", body: "Rework: name the ticket." });
    const moved = readPayload(await run("workboard_move", { id: "GLB-1.01", status: "todo" }));

    expect(moved.card).toMatchObject({ id: card.id, status: "todo" });
    expect((await store.get(card.id))?.metadata?.comments?.at(-1)?.body).toBe(
      "Rework: name the ticket.",
    );
  });

  it("refuses a key that names several cards and a retyped id", async () => {
    const { store, run } = await keyedBoard();
    await store.create({ title: "[FAC-35] Transfer the start grant" });
    await store.upsertBoard({ id: "factory", name: "Factory" });
    await store.create({ boardId: "factory", title: "[FAC-35] Copy of the grant card" });
    const card = await store.create({ boardId: "glovebox", title: "Bandit B324" });

    await expect(run("workboard_move", { id: "FAC-35", status: "todo" })).rejects.toThrow(
      "card key FAC-35 names 2 cards",
    );
    const retyped = `${card.id.slice(0, 21)}${card.id.slice(23)}`;
    await expect(run("workboard_move", { id: retyped, status: "todo" })).rejects.toThrow(
      `card not found: ${retyped}`,
    );
  });
});

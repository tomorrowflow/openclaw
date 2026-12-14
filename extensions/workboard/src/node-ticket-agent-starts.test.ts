// Workboard tests cover agent starts of node tickets within a board's agentStarts ceiling (FAC-34).
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import { createNodeGateway, NODE_TARGET } from "./node-ticket.test-support.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";
import { projectWorkboardTrust } from "./trust-kpis.js";

describe("agent starts", () => {
  async function board() {
    const store = createWorkboardSqliteTestStore();
    store.nodeTicketConcurrency = 4;
    await store.upsertBoard({
      id: "app",
      orchestration: {
        defaultAssignee: "dev",
        targetRoutes: [
          { labels: ["class:server-fix"], target: NODE_TARGET },
          { labels: ["class:web-security"], target: NODE_TARGET },
        ],
        classRungs: { "server-fix": { rung: "c" } },
        agentStarts: { agentId: "chef", perDay: 2, rungs: ["c"] },
      },
    });
    const gateway = createNodeGateway();
    const handoffs = createNodeTicketHandoffs({
      store,
      runtime: gateway,
      config: () => ({}),
      github: { token: () => undefined },
      start: async (cardId, queue) =>
        await dispatchAndStartWorkboardCards({
          store,
          subagent: { run: vi.fn() },
          nodeTickets: gateway,
          options: { cardId, maxStarts: 1, ...(queue ? { queue } : {}) },
        }),
    });
    const create = async (
      title: string,
      label = "class:server-fix",
      status: "todo" | "backlog" = "todo",
    ) => await store.create({ title, boardId: "app", status, labels: [label] });
    const startAs = async (agentId: string, id: string) => {
      const tool = expectDefined(
        createWorkboardTools({ store, context: { agentId } }).find(
          (entry) => entry.name === "workboard_start",
        ),
        "workboard_start tool",
      );
      return await tool.execute("call", { id });
    };
    return { store, handoffs, create, startAs };
  }

  it("starts the agent's card through the queue and counts it apart in the trust KPIs", async () => {
    const { store, handoffs, create, startAs } = await board();
    const byAgent = await create("Fix the upload retry");
    const byOperator = await create("Fix the upload timeout");
    await store.update(byOperator.id, {
      metadata: { automation: { agentStart: { agentId: "chef", requestedAt: Date.now() } } },
    });

    await startAs("chef", byAgent.id);
    await handoffs.resume(vi.fn());

    const started = await store.get(byAgent.id);
    expect(started?.status).toBe("running");
    expect(started?.metadata?.automation?.agentStart?.agentId).toBe("chef");
    expect(started?.metadata?.comments?.at(-1)?.body).toContain(
      "Started by chef (agent start 1 of 2",
    );
    // A raw metadata patch cannot make the operator's card read as an agent start.
    expect((await store.get(byOperator.id))?.metadata?.automation?.agentStart).toBeUndefined();
    const trust = projectWorkboardTrust(await store.list(), "app", Date.now());
    expect(trust.total.tickets).toBe(2);
    expect(trust.agentStarted?.tickets).toBe(1);
    expect(trust.classes[0]?.agentStarted?.tickets).toBe(1);
  });

  it("refuses a start beyond the ceiling, on a class outside the rungs, or by another agent", async () => {
    const { create, startAs } = await board();
    for (const title of ["One", "Two"]) {
      await startAs("chef", (await create(title)).id);
    }

    await expect(startAs("chef", (await create("Three")).id)).rejects.toThrow(
      "allows chef 2 starts in 24 hours, and all are used",
    );
    await expect(
      startAs("chef", (await create("Harden login", "class:web-security")).id),
    ).rejects.toThrow("this card's class is at rung a");
    await expect(startAs("dev", (await create("Four")).id)).rejects.toThrow(
      "does not let dev start node tickets",
    );
  });

  it("refuses to start a backlog card and leaves it in backlog", async () => {
    const { store, create, startAs } = await board();
    const idea = await create("Fix the upload retry", "class:server-fix", "backlog");

    await expect(startAs("chef", idea.id)).rejects.toThrow("This card is in backlog");
    const after = await store.get(idea.id);
    expect(after?.status).toBe("backlog");
    expect(after?.startRequest).toBeUndefined();
  });
});

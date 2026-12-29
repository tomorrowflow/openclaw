// Workboard tests cover the deploy's hold on node-ticket starts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import { createNodeGateway, NODE_TARGET } from "./node-ticket.test-support.js";
import { createWorkboardStartHolds, type WorkboardStartHold } from "./start-hold.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

const NOW = Date.parse("2026-12-29T13:44:00Z");
const UNTIL = Date.parse("2026-12-29T15:44:00Z");
const ON_HOLD =
  "Starts are on hold while OpenClaw deploys (until 15:44 UTC). The card stays queued and starts when the deploy finishes.";

function memoryHolds() {
  const rows = new Map<string, WorkboardStartHold>();
  return createWorkboardStartHolds(() => ({
    register: async (key, value) => void rows.set(key, value),
    lookup: async (key) => rows.get(key),
    delete: async (key) => rows.delete(key),
  }));
}

describe("deploy start hold", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function board() {
    const store = createWorkboardSqliteTestStore();
    store.nodeTicketConcurrency = 4;
    store.startHolds = memoryHolds();
    await store.upsertBoard({
      id: "glovebox",
      orchestration: {
        defaultAssignee: "dev",
        targetRoutes: [{ labels: ["class:server-fix"], target: NODE_TARGET }],
        classRungs: { "server-fix": { rung: "c" } },
        agentStarts: { agentId: "chef", perDay: 4, rungs: ["c"] },
      },
    });
    const gateway = createNodeGateway();
    const start = async (cardId?: string, queue?: "request" | "drain" | "probe") =>
      await dispatchAndStartWorkboardCards({
        store,
        subagent: { run: vi.fn() },
        nodeTickets: gateway,
        options: cardId ? { cardId, maxStarts: 1, ...(queue ? { queue } : {}) } : {},
      });
    const handoffs = createNodeTicketHandoffs({
      store,
      runtime: gateway,
      config: () => ({}),
      github: { token: () => undefined },
      start,
    });
    const create = async (title: string, status: "todo" | "ready" = "todo") =>
      await store.create({ title, boardId: "glovebox", status, labels: ["class:server-fix"] });
    const chefStart = async (id: string) => {
      const tool = expectDefined(
        createWorkboardTools({ store, context: { agentId: "chef" } }).find(
          (entry) => entry.name === "workboard_start",
        ),
        "workboard_start tool",
      );
      return (await tool.execute("call", { id })).details as { onHold?: string };
    };
    return { store, start, handoffs, create, chefStart };
  }

  it("queues a chef start while held and starts it after the release", async () => {
    const { store, handoffs, create, chefStart } = await board();
    const holds = expectDefined(store.startHolds, "start holds");
    await holds.hold(UNTIL);
    const card = await create("GLB-4.08 Fix the glovebox latch");

    expect((await chefStart(card.id)).onHold).toBe(ON_HOLD);
    await handoffs.resume(vi.fn());
    const queued = await store.get(card.id);
    expect(queued?.status).toBe("todo");
    expect(queued?.startRequest?.source).toBe("agent");

    await holds.release();
    expect((await chefStart(card.id)).onHold).toBeUndefined();
    await handoffs.resume(vi.fn());
    expect((await store.get(card.id))?.status).toBe("running");
  });

  it("keeps a ready ticket out of the scheduled pass until the hold expires", async () => {
    const { store, start, create } = await board();
    await expectDefined(store.startHolds, "start holds").hold(UNTIL);
    const card = await create("Fix the latch", "ready");

    expect((await start()).started).toEqual([]);
    expect((await store.get(card.id))?.status).toBe("ready");

    vi.setSystemTime(UNTIL + 1);
    expect((await start()).started.map((run) => run.cardId)).toEqual([card.id]);
  });

  it("queues the operator's start with the hold as its notice", async () => {
    const { store, start, handoffs, create } = await board();
    const holds = expectDefined(store.startHolds, "start holds");
    await holds.hold(UNTIL);
    const card = await create("Fix the latch");

    const result = await start(card.id, "request");
    expect(result.started).toEqual([]);
    expect(result.startFailures[0]?.error).toBe(ON_HOLD);
    const queued = await store.get(card.id);
    expect(queued?.startRequest?.source).toBe("operator");
    expect(queued?.metadata?.comments?.at(-1)?.body).toBe(ON_HOLD);

    await holds.release();
    await handoffs.resume(vi.fn());
    expect((await store.get(card.id))?.status).toBe("running");
  });
});

describe("start hold state", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "workboard-start-hold-"));
  });
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const open = () =>
    createWorkboardStartHolds(() =>
      createPluginStateKeyedStoreV2ForTests<WorkboardStartHold>(
        "workboard",
        { namespace: "start-hold", maxEntries: 1, env: { OPENCLAW_STATE_DIR: stateDir } },
        { assertCurrent() {} },
      ),
    );

  it("outlasts a restart and ends at its deadline", async () => {
    const until = Date.now() + 60_000;
    await open().hold(until);
    await closeOpenClawStateDatabaseAsync();

    const reopened = open();
    expect(await reopened.current()).toEqual({ until });
    expect(await reopened.current(until)).toBeUndefined();
    expect(await reopened.release()).toBe(true);
    expect(await reopened.current()).toBeUndefined();
  });

  it("refuses a deadline in the past or beyond four hours", async () => {
    const holds = open();
    await expect(holds.hold(Date.now() - 1)).rejects.toThrow("within the next 4 hours");
    await expect(holds.hold(Date.now() + 5 * 60 * 60 * 1000)).rejects.toThrow(
      "within the next 4 hours",
    );
  });
});

// Workboard tests cover the deploy's hold on node-ticket starts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import {
  createNodeGateway,
  finishNodeTicket,
  memoryStartHolds,
  NODE_TARGET,
  questionsReport,
  removeTempRoots,
} from "./node-ticket.test-support.js";
import { createWorkboardStartHolds, type WorkboardStartHold } from "./start-hold.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

const NOW = Date.parse("2026-12-29T13:44:00Z");
const UNTIL = Date.parse("2026-12-29T15:44:00Z");
const ON_HOLD =
  "Starts are on hold while OpenClaw deploys (until 15:44 UTC). The card stays queued and starts when the deploy finishes.";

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
    store.startHolds = memoryStartHolds();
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
    return { store, gateway, start, handoffs, create, chefStart };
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

  it("runs the operator's Start while held", async () => {
    const { store, gateway, create } = await board();
    await expectDefined(store.startHolds, "start holds").hold(UNTIL);
    const { api, invoke } = createGatewayMethodCapture();
    Object.assign(api.runtime, { gateway, subagent: { run: vi.fn() } });
    registerWorkboardGatewayMethods({ api, store });
    const card = await create("Fix the latch");

    const respond = await invoke("workboard.cards.start", { id: card.id });

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1]).not.toHaveProperty("queued");
    const started = await store.get(card.id);
    expect(started?.status).toBe("running");
    expect(started?.metadata?.comments ?? []).toEqual([]);
  });

  it("drains the operator's Start queued for its parents while held, not chef's", async () => {
    const { store, start, handoffs, create, chefStart } = await board();
    await expectDefined(store.startHolds, "start holds").hold(UNTIL);
    const parent = await store.create({ title: "Design the latch", boardId: "glovebox" });
    const operatorCard = await store.create({
      title: "Fix the latch",
      boardId: "glovebox",
      status: "todo",
      labels: ["class:server-fix"],
      parents: [parent.id],
    });
    const chefCard = await create("Fix the hinge");

    const queued = await start(operatorCard.id, "request");
    expect(queued.queued?.startRequest?.source).toBe("operator");
    expect((await chefStart(chefCard.id)).onHold).toBe(ON_HOLD);
    await store.move(parent.id, "done", undefined);
    await handoffs.resume(vi.fn());

    expect((await store.get(operatorCard.id))?.status).toBe("running");
    expect((await store.get(chefCard.id))?.status).toBe("todo");
  });

  it("runs chef's queued card through the hold once the operator presses Start", async () => {
    const { store, gateway, handoffs, chefStart } = await board();
    await expectDefined(store.startHolds, "start holds").hold(UNTIL);
    const { api, invoke } = createGatewayMethodCapture();
    Object.assign(api.runtime, { gateway, subagent: { run: vi.fn() } });
    registerWorkboardGatewayMethods({ api, store });
    const parent = await store.create({ title: "Design the latch", boardId: "glovebox" });
    const card = await store.create({
      title: "Fix the latch",
      boardId: "glovebox",
      status: "todo",
      labels: ["class:server-fix"],
      parents: [parent.id],
    });
    expect((await chefStart(card.id)).onHold).toBe(ON_HOLD);
    const requestedAt = (await store.get(card.id))?.startRequest?.requestedAt;

    await invoke("workboard.cards.start", { id: card.id });
    expect((await store.get(card.id))?.startRequest).toEqual({ requestedAt, source: "operator" });
    await store.move(parent.id, "done", undefined);
    await handoffs.resume(vi.fn());

    expect((await store.get(card.id))?.status).toBe("running");
  });

  it("wakes the handoff owner when the hold is released", async () => {
    const { store } = await board();
    await expectDefined(store.startHolds, "start holds").hold(UNTIL);
    const { api, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api, store });
    const changed = vi.fn();
    store.subscribeChanges(changed);

    await invoke("workboard.starts.release", {});

    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe("deploy start hold on a reopen", () => {
  afterEach(() => {
    removeTempRoots();
  });

  it("keeps an answered ticket queued while held and resumes it with the answers after the release", async () => {
    const { store, card, handoffs, warn, gateway } = await finishNodeTicket({
      messages: questionsReport,
    });
    await handoffs.resume(warn);
    store.startHolds = memoryStartHolds();
    await store.startHolds.hold(Date.now() + 60 * 60 * 1000);
    const launches = () =>
      gateway.respond.mock.calls.filter(([method]) => method === "sessions.create").length;
    const launched = launches();

    await store.addComment(card.id, { body: "Return []; the CLI treats it as no-op." });
    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);
    await handoffs.resume(warn);

    const queued = await store.get(card.id);
    expect(queued?.status).toBe("todo");
    expect(queued?.startRequest).toBeDefined();
    expect(launches()).toBe(launched);

    await store.startHolds.release();
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    expect((await store.get(card.id))?.status).toBe("running");
    const [, launch] =
      gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create") ?? [];
    expect(launch?.message).toContain("## Answers to your questions");
    expect(launch?.message).toContain("Return []; the CLI treats it as no-op.");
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

// Workboard tests cover queued node-ticket starts draining as parents finish and route slots free up.
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { runSessionSweep } from "./lifecycle-sync.test-support.js";
import type { AccountFree } from "./node-ticket-accounts.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import { createNodeGateway, NODE_TARGET } from "./node-ticket.test-support.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

describe("node ticket start queue", () => {
  const LINUX = { ...NODE_TARGET, nodeId: "linux-factory" };

  /**
   * A board whose iOS and server routes each run one ticket at a time, both
   * running one. `accountFreeAt` answers when an agent next has a Claude
   * account outside cooldown for a model; by default no agent has one recorded.
   */
  async function fullRoutes(
    accountFreeAt: (
      agentId: string,
      now: number,
      model?: string,
    ) => AccountFree | undefined | Promise<AccountFree | undefined> = () => undefined,
  ) {
    const store = createWorkboardSqliteTestStore();
    store.nodeTicketConcurrency = 4;
    await store.upsertBoard({
      id: "app",
      orchestration: {
        defaultAssignee: "dev",
        targetRoutes: [
          { labels: ["class:ios-ui"], target: NODE_TARGET, maxConcurrent: 1 },
          { labels: ["class:server-fix"], target: LINUX, maxConcurrent: 1 },
        ],
      },
    });
    const gateway = createNodeGateway();
    const dispatch = async (options: { cardId?: string; queue?: "request" | "drain" | "probe" }) =>
      await dispatchAndStartWorkboardCards({
        store,
        subagent: { run: vi.fn() },
        nodeTickets: gateway,
        modelAccounts: {
          accountFreeAt: async (_config, agentId, now, model) =>
            await accountFreeAt(agentId, now, model),
        },
        options: { maxStarts: 1, ...options },
      });
    const start = async (cardId: string, queue?: "request" | "drain" | "probe") =>
      await dispatch({ cardId, ...(queue ? { queue } : {}) });
    const schedule = async () => await dispatch({});
    const handoffs = createNodeTicketHandoffs({
      store,
      runtime: gateway,
      config: () => ({}),
      github: { token: () => undefined },
      start,
    });
    const create = async (title: string, label: string) =>
      await store.create({ title, boardId: "app", status: "todo", labels: [label] });
    const runningIos = await create("Fix the header", "class:ios-ui");
    const runningServer = await create("Fix the upload", "class:server-fix");
    for (const card of [runningIos, runningServer]) {
      expect((await start(card.id)).started).toHaveLength(1);
    }
    const toReview = async (cardId: string) => {
      const claim = (await store.get(cardId))?.metadata?.claim;
      await store.move(cardId, "review", undefined, {
        ownerId: claim?.ownerId ?? "",
        token: claim?.token ?? "",
      });
    };
    return {
      store,
      gateway,
      start,
      schedule,
      handoffs,
      create,
      runningIos,
      runningServer,
      toReview,
    };
  }

  it("starts the oldest queued request first when its route frees a slot", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const { store, start, handoffs, create, runningIos, toReview } = await fullRoutes();
      const older = await create("Fix the wake word", "class:ios-ui");
      const newer = await create("Fix the badge", "class:ios-ui");
      for (const card of [older, newer]) {
        vi.advanceTimersByTime(1000);
        expect((await start(card.id, "request")).queued).toBeDefined();
      }
      const warn = vi.fn();
      await handoffs.resume(warn);
      expect((await store.get(older.id))?.status).toBe("todo");

      await toReview(runningIos.id);
      await handoffs.resume(warn);

      expect(warn).not.toHaveBeenCalled();
      const started = await store.get(older.id);
      expect(started?.status).toBe("running");
      expect(started?.startRequest).toBeUndefined();
      const waiting = await store.get(newer.id);
      expect(waiting?.status).toBe("todo");
      expect(waiting?.startRequest).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slot that frees mid-pass for the oldest request, not a later card the pass reaches", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const { store, gateway, start, create, runningIos, toReview } = await fullRoutes();
      const older = await create("Fix the wake word", "class:ios-ui");
      const newer = await create("Fix the badge", "class:ios-ui");
      for (const card of [older, newer]) {
        vi.advanceTimersByTime(1000);
        expect((await start(card.id, "request")).queued).toBeDefined();
      }
      // The running ticket reaches review while the pass walks the queue: after
      // the older request found the route full, before the newer one's turn.
      let freed = false;
      const handoffs = createNodeTicketHandoffs({
        store,
        runtime: gateway,
        config: () => ({}),
        github: { token: () => undefined },
        start: async (cardId, queue) => {
          const result = await start(cardId, queue);
          if (!freed) {
            freed = true;
            await toReview(runningIos.id);
          }
          return result;
        },
      });
      const warn = vi.fn();

      await handoffs.resume(warn);
      expect((await store.get(newer.id))?.status).toBe("todo");

      // The pass the review triggers starts the older request.
      await handoffs.resume(warn);
      expect(warn).not.toHaveBeenCalled();
      expect((await store.get(older.id))?.status).toBe("running");
      expect((await store.get(newer.id))?.status).toBe("todo");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a queued card on a free route while an older request waits on a full one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const { store, start, handoffs, create, runningServer, toReview } = await fullRoutes();
      const ios = await create("Fix the wake word", "class:ios-ui");
      const server = await create("Fix the retry", "class:server-fix");
      for (const card of [ios, server]) {
        vi.advanceTimersByTime(1000);
        expect((await start(card.id, "request")).queued).toBeDefined();
      }

      await toReview(runningServer.id);
      await handoffs.resume(vi.fn());

      expect((await store.get(server.id))?.status).toBe("running");
      const waiting = await store.get(ios.id);
      expect(waiting?.status).toBe("todo");
      expect(waiting?.startRequest).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds an agent's node tickets on every node until its usage limit resets, while another agent's tickets start", async () => {
    // 22:50 in Berlin; the Claude CLI's limit resets at 23:10 there.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-25T21:50:00Z") });
    try {
      const resetsAt = Date.parse("2026-11-25T22:10:00Z");
      const coolingUntil = new Map<string, number>();
      const { store, start, handoffs, create, runningIos, runningServer, toReview } =
        await fullRoutes((agentId, now) => ({ at: Math.max(now, coolingUntil.get(agentId) ?? 0) }));
      const queuedServer = await create("Fix the retry", "class:server-fix");
      expect((await start(queuedServer.id, "request")).queued).toBeDefined();

      // The Gateway cools the account down when the run fails, before the board records the failure.
      coolingUntil.set("dev", resetsAt);
      await toReview(runningServer.id);
      await handoffs.resume(vi.fn());
      const held = await store.get(queuedServer.id);
      expect(held?.status).toBe("todo");
      expect(held?.metadata?.attempts ?? []).toEqual([]);

      const running = await store.get(runningIos.id);
      const sessionKey = running?.execution?.sessionKey ?? "";
      const runId = running?.execution?.runId;
      const limit = "You've hit your session limit · resets 11:10pm (Europe/Berlin)";
      // agent_end carries the error while the session still runs; the sweep then sees it fail.
      await syncWorkboardAgentEnded({
        store,
        event: { runId, success: false, error: limit, messages: [] },
        context: { runId, sessionKey },
        readSessions: async () => ({
          sessions: [{ key: sessionKey, status: "running" as const, hasActiveRun: true }],
          complete: true,
        }),
      });
      await runSessionSweep({
        store,
        sessions: [
          { key: sessionKey, status: "failed", hasActiveRun: false, updatedAt: Date.now() + 1 },
        ],
      });

      const requeued = await store.get(runningIos.id);
      expect(requeued?.status).toBe("todo");
      expect(requeued?.startRequest?.usageLimitResetsAt).toBe(resetsAt);
      expect(requeued?.metadata?.comments?.at(-1)?.body).toBe(
        `The agent's model account hit its usage limit on node mac-factory (${limit}). This ticket is queued again. It starts on the agent's next model account when one is free; otherwise it starts after the reset at 2026-11-25 22:10 UTC, and no other node ticket of its agent on that model starts until then.`,
      );
      const next = await create("Fix the badge", "class:ios-ui");
      const requested = await start(next.id, "request");
      expect(requested.started).toEqual([]);
      expect(requested.queued?.metadata?.comments?.at(-1)?.body).toBe(
        "This ticket waits for the Claude accounts of agent dev, which hit their usage limit; it starts after the reset at 2026-11-25 22:10 UTC.",
      );
      await handoffs.resume(vi.fn());
      expect((await store.get(queuedServer.id))?.metadata?.attempts ?? []).toEqual([]);
      // Another agent's accounts are not limited, so its ticket starts on the same node.
      const other = await store.create({
        title: "Fix the splash",
        boardId: "app",
        status: "todo",
        labels: ["class:ios-ui"],
        agentId: "ops",
      });
      expect((await start(other.id, "request")).started).toHaveLength(1);

      vi.setSystemTime(resetsAt + 60_000);
      await handoffs.resume(vi.fn());

      expect((await store.get(queuedServer.id))?.status).toBe("running");
      // The other agent's ticket holds the iOS route's slot.
      expect((await store.get(runningIos.id))?.status).toBe("todo");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a usage-limited ticket on the agent's next account, holding it once that fails too", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-25T21:50:00Z") });
    try {
      const { store, gateway, handoffs, runningIos } = await fullRoutes((_agentId, now) => ({
        at: now,
      }));
      // Each start is its own Gateway run, so its agent_end names a new run id.
      const reply = expectDefined(gateway.respond.getMockImplementation(), "gateway fake");
      let retries = 0;
      gateway.respond.mockImplementation((method, params) => {
        const answer = reply(method, params);
        return method === "sessions.create"
          ? { ...(answer as object), runId: `run-node-retry-${++retries}` }
          : answer;
      });
      const hitLimit = async () => {
        const running = await store.get(runningIos.id);
        const sessionKey = running?.execution?.sessionKey ?? "";
        const runId = running?.execution?.runId;
        await syncWorkboardAgentEnded({
          store,
          event: {
            runId,
            success: false,
            error: "You've hit your session limit · resets 11:10pm (Europe/Berlin)",
            messages: [],
          },
          context: { runId, sessionKey },
          readSessions: async () => ({
            sessions: [{ key: sessionKey, status: "running" as const, hasActiveRun: true }],
            complete: true,
          }),
        });
        await runSessionSweep({
          store,
          sessions: [
            { key: sessionKey, status: "failed", hasActiveRun: false, updatedAt: Date.now() + 1 },
          ],
        });
        expect((await store.get(runningIos.id))?.status).toBe("todo");
      };

      await hitLimit();
      await handoffs.resume(vi.fn());
      expect((await store.get(runningIos.id))?.status).toBe("running");

      vi.setSystemTime(Date.now() + 60_000);
      await hitLimit();
      await handoffs.resume(vi.fn());
      expect((await store.get(runningIos.id))?.status).toBe("todo");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a ready ticket once that it waits for its agent's unavailable Claude accounts", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-25T21:50:00Z") });
    try {
      const available = Date.parse("2026-11-25T22:10:00Z");
      let overloaded = false;
      const { store, schedule, runningServer, toReview } = await fullRoutes((_agentId, now) =>
        overloaded ? { at: available, reason: "overloaded" } : { at: now },
      );
      overloaded = true;
      await toReview(runningServer.id);
      const ready = await store.create({
        title: "Fix the retry",
        boardId: "app",
        status: "ready",
        labels: ["class:server-fix"],
      });

      await schedule();
      vi.setSystemTime(Date.now() + 60_000);
      await schedule();
      const held = await store.get(ready.id);
      expect(held?.status).toBe("ready");
      expect(held?.metadata?.comments?.map((comment) => comment.body)).toEqual([
        "This ticket waits for the Claude accounts of agent dev, which are unavailable (overloaded); it starts when they are available again at 2026-11-25 22:10 UTC.",
      ]);

      overloaded = false;
      vi.setSystemTime(available + 60_000);
      await schedule();
      expect((await store.get(ready.id))?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds only the tickets whose own model is limited", async () => {
    const FABLE = "anthropic/claude-fable-5-2";
    const { store, start, create, runningIos, runningServer, toReview } = await fullRoutes(
      (_agentId, now, model) =>
        model === FABLE ? { at: now + 60 * 60 * 1000, reason: "rate_limit" } : { at: now },
    );
    await toReview(runningIos.id);
    await toReview(runningServer.id);
    const spec = await create("Spec the sync", "class:server-fix");
    await store.setTargetModel(spec.id, FABLE);
    const fix = await create("Fix the badge", "class:ios-ui");

    expect((await start(spec.id, "request")).started).toEqual([]);
    expect((await start(fix.id, "request")).started).toHaveLength(1);
  });

  it("starts node tickets when reading an agent's Claude accounts hangs", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"], now: Date.now() });
    try {
      let hung = false;
      let hungReads = 0;
      const { store, start, create, runningIos, runningServer, toReview } = await fullRoutes(
        (_agentId, now) => {
          if (!hung) {
            return { at: now };
          }
          hungReads++;
          return new Promise<never>(() => {});
        },
      );
      hung = true;
      await toReview(runningIos.id);
      await toReview(runningServer.id);
      const first = await create("Fix the badge", "class:ios-ui");
      const second = await create("Fix the retry", "class:server-fix");

      // The second pass queues behind the first; each gives up on its read in turn.
      const passes = Promise.all([start(first.id, "request"), start(second.id, "request")]);
      for (let pass = 0; pass < 2; pass++) {
        await vi.waitUntil(() => hungReads > pass);
        await vi.advanceTimersByTimeAsync(5_000);
      }

      for (const pass of await passes) {
        expect(pass.started).toHaveLength(1);
      }
      expect((await store.get(second.id))?.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a card queued on its parents once they are done", async () => {
    const { store, start, handoffs, runningServer, toReview } = await fullRoutes();
    await toReview(runningServer.id);
    const parent = await store.create({
      title: "Design the retry",
      boardId: "app",
      status: "todo",
    });
    const child = await store.create({
      title: "Fix the retry",
      boardId: "app",
      status: "todo",
      labels: ["class:server-fix"],
      parents: [parent.id],
    });
    expect((await start(child.id, "request")).queued).toBeDefined();
    await handoffs.resume(vi.fn());
    expect((await store.get(child.id))?.startRequest).toBeDefined();

    await store.move(parent.id, "done", undefined);
    await handoffs.resume(vi.fn());

    const started = await store.get(child.id);
    expect(started?.status).toBe("running");
    expect(started?.startRequest).toBeUndefined();
  });

  it("drops a request when the card moves to backlog and never starts it after it moves back", async () => {
    const { store, start, handoffs, create, runningIos, toReview } = await fullRoutes();
    const card = await create("Fix the wake word", "class:ios-ui");
    expect((await start(card.id, "request")).queued).toBeDefined();

    await store.move(card.id, "backlog", undefined);
    expect((await store.get(card.id))?.startRequest).toBeUndefined();
    await store.move(card.id, "todo", undefined);
    await toReview(runningIos.id);
    await handoffs.resume(vi.fn());

    const stored = await store.get(card.id);
    expect(stored?.status).toBe("todo");
    expect(stored?.startRequest).toBeUndefined();
  });

  it("blocks a queued card whose start fails for another reason than a full slot", async () => {
    const { store, start, handoffs, create, runningIos, toReview } = await fullRoutes();
    const card = await create("Fix the wake word", "class:ios-ui");
    expect((await start(card.id, "request")).queued).toBeDefined();
    await store.update(card.id, { workspace: { kind: "dir", path: "/tmp/elsewhere" } });

    await toReview(runningIos.id);
    await handoffs.resume(vi.fn());

    const blocked = await store.get(card.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.startRequest).toBeUndefined();
    expect(blocked?.metadata?.comments?.at(-1)?.body).toContain(
      "The queued start failed: node-claude targets use a node worktree",
    );
  });

  it("keeps a queued card queued when it changes while the drain starts it", async () => {
    const { store, start, handoffs, create, runningIos, toReview } = await fullRoutes();
    const card = await create("Fix the wake word", "class:ios-ui");
    expect((await start(card.id, "request")).queued).toBeDefined();
    const claim = store.claim.bind(store);
    vi.spyOn(store, "claim").mockImplementationOnce(async (...args) => {
      // An edit lands between the drain's read and its claim.
      await store.update(card.id, { agentId: "reviewer" });
      return await claim(...args);
    });

    await toReview(runningIos.id);
    await handoffs.resume(vi.fn());

    const waiting = await store.get(card.id);
    expect(waiting?.status).toBe("todo");
    expect(waiting?.startRequest).toBeDefined();

    await handoffs.resume(vi.fn());
    expect((await store.get(card.id))?.status).toBe("running");
  });
});

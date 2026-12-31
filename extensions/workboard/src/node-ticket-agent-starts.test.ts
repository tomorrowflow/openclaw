// Workboard tests cover agent starts of node tickets within a board's agentStarts ceiling (FAC-34).
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { runSessionSweep } from "./lifecycle-sync.test-support.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import { formatUsageLimitReset } from "./node-ticket-start-queue.js";
import {
  applyNodeTicketReport,
  moveEndedNodeRoundToReview,
  NODE_TICKET_SETTLED_WITHOUT_REPORT,
} from "./node-ticket.js";
import {
  createNodeGateway,
  doneReport,
  endedSession,
  NODE_TARGET,
  questionsReport,
  reportMessages,
  reviewedDoneReport,
  settledSession,
} from "./node-ticket.test-support.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";
import { projectWorkboardTrust } from "./trust-kpis.js";

describe("agent starts", () => {
  async function board(
    gatewayOptions: { failGit?: string; existingBranch?: string } = {},
    rungs: Array<"a" | "b" | "c"> = ["c"],
  ) {
    const store = createWorkboardSqliteTestStore();
    store.nodeTicketConcurrency = 4;
    const grant = async (perDay: number) =>
      await store.upsertBoard({
        id: "app",
        orchestration: {
          defaultAssignee: "dev",
          targetRoutes: [
            { labels: ["class:server-fix"], target: NODE_TARGET },
            { labels: ["class:web-security"], target: NODE_TARGET },
          ],
          classRungs: { "server-fix": { rung: "c" } },
          agentStarts: { agentId: "chef", perDay, rungs },
        },
      });
    await grant(2);
    const gateway = createNodeGateway(gatewayOptions);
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
    const endRun = async (id: string, end: { error: string } | { messages: unknown[] }) => {
      const running = expectDefined(await store.get(id), "running card");
      const { sessionKey, runId } = expectDefined(running.execution, "execution");
      const success = "messages" in end;
      await syncWorkboardAgentEnded({
        store,
        event: success
          ? { runId, success, messages: end.messages }
          : { runId, success, error: end.error, messages: [] },
        context: { runId, sessionKey },
        readSessions: endedSession(success),
      });
      return expectDefined(await store.get(id), "ended card");
    };
    const failRun = async (id: string, error: string) => await endRun(id, { error });
    // A Gateway restart cancels the run: its end carries no report, and the
    // session then stays idle until the second sweep blocks the card.
    const settleWithoutReport = async (id: string) => {
      const { sessionKey: runSession, runId } = expectDefined(
        (await store.get(id))?.execution,
        "run",
      );
      const sessionKey = expectDefined(runSession, "run session");
      const settled = settledSession(sessionKey);
      await syncWorkboardAgentEnded({
        store,
        event: { runId, success: false, messages: [] },
        context: { runId, sessionKey },
        readSessions: settled.readSessions,
      });
      await runSessionSweep({ store, sessions: [settled.session] });
      await runSessionSweep({ store, sessions: [settled.session] });
      return expectDefined(await store.get(id), "settled card");
    };
    return {
      store,
      gateway,
      handoffs,
      grant,
      create,
      startAs,
      endRun,
      failRun,
      settleWithoutReport,
    };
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
    // The event check's gate counts the agent's starts from workboard_list alone.
    const list = expectDefined(
      createWorkboardTools({ store, context: { agentId: "chef" } }).find(
        (entry) => entry.name === "workboard_list",
      ),
      "workboard_list tool",
    );
    const listed = (await list.execute("call", { boardId: "app" })).details as {
      cards: Array<{ id: string; agentStart?: { agentId: string } }>;
    };
    expect(listed.cards.find((card) => card.id === byAgent.id)?.agentStart?.agentId).toBe("chef");
    expect(listed.cards.find((card) => card.id === byOperator.id)?.agentStart).toBeUndefined();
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

  it("queues a start whose node disconnected before the round reported once more, for when the node is back, without another agent start", async () => {
    const { store, gateway, handoffs, create, startAs, failRun } = await board();
    const dropped = await create("Fix the upload retry");
    await startAs("chef", dropped.id);
    await handoffs.resume(vi.fn());
    gateway.node.connected = false;

    const queued = await failRun(dropped.id, "node disconnected (agent.cli.claude.run.v1)");
    expect(queued.status).toBe("todo");
    expect(queued.startRequest?.source).toBe("node_gone_retry");
    await handoffs.resume(vi.fn());
    expect((await store.get(dropped.id))?.status).toBe("todo");
    gateway.node.connected = true;
    await handoffs.resume(vi.fn());

    expect((await store.get(dropped.id))?.status).toBe("running");
    const next = await create("Fix the upload timeout");
    await startAs("chef", next.id);
    expect((await store.get(next.id))?.metadata?.comments?.at(-1)?.body).toContain(
      "Started by chef (agent start 2 of 2",
    );
  });

  it("queues a start whose node was not connected at launch once more, for when the node is back", async () => {
    const { store, gateway, handoffs, create, startAs } = await board();
    const card = await create("Fix the upload retry");
    gateway.node.connected = false;
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());

    const queued = await store.get(card.id);
    expect(queued?.status).toBe("todo");
    expect(queued?.startRequest?.source).toBe("node_gone_retry");
    gateway.node.connected = true;
    await handoffs.resume(vi.fn());
    expect((await store.get(card.id))?.status).toBe("running");
  });

  it("blocks a round whose node went away a second time instead of retrying it again", async () => {
    const { handoffs, create, startAs, failRun } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    await failRun(card.id, "node disconnected (agent.cli.claude.run.v1)");
    await handoffs.resume(vi.fn());

    const blocked = await failRun(card.id, "node disconnected (agent.cli.claude.run.v1)");
    expect(blocked.status).toBe("blocked");
    expect(blocked.startRequest).toBeUndefined();
    expect(blocked.metadata?.comments?.at(-1)?.body).toBe(
      "The run failed: node disconnected (agent.cli.claude.run.v1)",
    );
  });

  it("retries an answer round whose node disconnected as the same answer round", async () => {
    const { store, handoffs, create, startAs, endRun, failRun } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    expect((await endRun(card.id, { messages: questionsReport })).status).toBe("review");
    await store.addComment(card.id, { body: "Return []." }, undefined, "operator");
    await store.move(card.id, "todo", undefined);
    await handoffs.resume(vi.fn());

    const queued = await failRun(card.id, "node disconnected (agent.cli.claude.run.v1)");
    expect(queued.startRequest?.source).toBe("node_gone_retry");
    await handoffs.resume(vi.fn());

    const retried = await store.get(card.id);
    expect(retried?.status).toBe("running");
    expect(retried?.metadata?.automation?.target?.worktree).toMatchObject({
      feedback: { kind: "answer" },
      questions: { rounds: 1, operatorAnswers: 1 },
    });
  });

  it("queues an answer round whose node is not connected at launch, and runs it as the same round once the node is back", async () => {
    const { store, gateway, handoffs, create, startAs, endRun } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    expect((await endRun(card.id, { messages: questionsReport })).status).toBe("review");
    await store.addComment(card.id, { body: "Return []." }, undefined, "operator");
    gateway.node.connected = false;
    await store.move(card.id, "todo", undefined);
    await handoffs.resume(vi.fn());

    const queued = await store.get(card.id);
    expect(queued?.status).toBe("todo");
    expect(queued?.startRequest?.source).toBe("node_gone_retry");
    gateway.node.connected = true;
    await handoffs.resume(vi.fn());

    const retried = await store.get(card.id);
    expect(retried?.status).toBe("running");
    expect(retried?.metadata?.automation?.target?.worktree).toMatchObject({
      feedback: { kind: "answer" },
      questions: { rounds: 1, operatorAnswers: 1 },
    });
  });

  it("restarts a first round whose session settled without a report in the worktree it left", async () => {
    const gatewayOptions: { failGit?: string; existingBranch?: string } = {};
    const { store, handoffs, create, startAs, settleWithoutReport } = await board(gatewayOptions);
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    expect((await settleWithoutReport(card.id)).status).toBe("blocked");
    await store.move(card.id, "todo", undefined);
    gatewayOptions.failGit = "worktree";
    gatewayOptions.existingBranch = `factory/${card.id}`;

    await startAs("chef", card.id);
    expect((await store.get(card.id))?.startRequest?.source).toBe("agent");
    await handoffs.resume(vi.fn());

    const retried = await store.get(card.id);
    expect(retried?.status).toBe("running");
    expect(retried?.metadata?.automation?.target?.worktree?.reusedFrom).toMatchObject({
      commitsSinceBase: 0,
    });
  });

  it("counts a restart against the ceiling with the start it retried", async () => {
    const { store, handoffs, create, startAs, settleWithoutReport } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    await settleWithoutReport(card.id);
    await store.move(card.id, "todo", undefined);
    await startAs("chef", card.id);

    await expect(startAs("chef", (await create("Fix the upload timeout")).id)).rejects.toThrow(
      "allows chef 2 starts in 24 hours, and all are used",
    );
  });

  it("leaves a round the operator stopped to the operator", async () => {
    const { store, handoffs, create, startAs } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    const { sessionKey: runSession, runId } = expectDefined(
      (await store.get(card.id))?.execution,
      "run",
    );
    const sessionKey = expectDefined(runSession, "run session");
    await store.nodeTicketStop(card.id, { action: "request" });
    await syncWorkboardAgentEnded({
      store,
      event: { runId, success: false, messages: [] },
      context: { runId, sessionKey },
      readSessions: endedSession(false),
    });
    await runSessionSweep({
      store,
      sessions: [
        { key: sessionKey, status: "killed", abortedLastRun: true, updatedAt: Date.now() },
      ],
    });
    expect((await store.get(card.id))?.status).toBe("todo");

    await expect(startAs("chef", card.id)).rejects.toThrow(
      "The operator stopped this round; only the operator restarts it.",
    );
  });

  it("leaves a round that reported a block or failed with an error to the operator", async () => {
    const { store, handoffs, create, startAs, endRun, failRun } = await board();
    const blocked = await create("Fix the upload retry");
    await startAs("chef", blocked.id);
    await handoffs.resume(vi.fn());
    const report = reportMessages({
      outcome: "blocked",
      summary: "The upload API is gone",
      questions: ["Which endpoint replaces it?"],
    });
    expect((await endRun(blocked.id, { messages: report })).status).toBe("blocked");
    await store.move(blocked.id, "todo", undefined);

    await expect(startAs("chef", blocked.id)).rejects.toThrow("only the operator restarts it");

    const crashed = await create("Fix the upload timeout");
    await startAs("chef", crashed.id);
    await handoffs.resume(vi.fn());
    await failRun(crashed.id, "Claude CLI exited with code 1");
    await store.move(crashed.id, "todo", undefined);
    await expect(startAs("chef", crashed.id)).rejects.toThrow("only the operator restarts it");
  });

  it("leaves a round whose report landed after the idle sweep blocked it to the operator", async () => {
    const { store, handoffs, create, startAs, settleWithoutReport } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    const stale = expectDefined(await store.get(card.id), "running card");
    expect((await settleWithoutReport(card.id)).status).toBe("blocked");

    await applyNodeTicketReport({
      store,
      card: stale,
      messages: reportMessages({
        outcome: "blocked",
        summary: "The upload API is gone",
        questions: ["Which endpoint replaces it?"],
      }),
      success: true,
    });
    const late = expectDefined(await store.get(card.id), "late card");
    expect(late.metadata?.attempts?.at(-1)?.error).toBe(NODE_TICKET_SETTLED_WITHOUT_REPORT);
    await store.move(card.id, "todo", undefined);

    await expect(startAs("chef", card.id)).rejects.toThrow(
      "This ticket's round did not end in a session that settled without a report; only the operator restarts it.",
    );
  });

  it("leaves a report-only round the idle sweep blocked before its move to review to the operator", async () => {
    const { store, handoffs, create, startAs, endRun } = await board({}, ["a", "c"]);
    const card = await create("Harden login", "class:web-security");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    const reported = await endRun(card.id, { messages: doneReport });
    const sessionKey = expectDefined(reported.execution?.sessionKey, "run session");
    const worktree = expectDefined(reported.metadata?.automation?.target?.worktree, "worktree");
    // What the import does with a round without commits, cut off by a restart before the move to review.
    await store.addProof(card.id, {
      label: "bundle import",
      status: "skipped",
      note: "No commits beyond the base: report-only round, nothing to import or publish",
    });
    await store.setNodeHandoff(card.id, { worktreePath: worktree.path });
    const settled = settledSession(sessionKey);
    await runSessionSweep({ store, sessions: [settled.session] });
    await runSessionSweep({ store, sessions: [settled.session] });
    const swept = expectDefined(await store.get(card.id), "swept card");
    expect(swept.status).toBe("blocked");
    expect(swept.metadata?.attempts?.at(-1)?.error).toBe(NODE_TICKET_SETTLED_WITHOUT_REPORT);
    await store.move(card.id, "todo", undefined);

    await expect(startAs("chef", card.id)).rejects.toThrow(
      "This ticket's round did not end in a session that settled without a report; only the operator restarts it.",
    );
  });

  it("names when the next start is possible from the start that leaves the window first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { grant, create, startAs } = await board();
      const hour = 60 * 60 * 1000;
      const first = Date.now();
      await grant(3);
      for (const [index, title] of ["One", "Two", "Three"].entries()) {
        vi.setSystemTime(first + index * hour);
        await startAs("chef", (await create(title)).id);
      }
      // Lowered to 2 with 3 starts in the window: the second start has to leave it too.
      await grant(2);
      vi.setSystemTime(first + 3 * hour);

      await expect(startAs("chef", (await create("Four")).id)).rejects.toThrow(
        `the next one is possible after ${formatUsageLimitReset(first + hour + 24 * hour)}.`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a report-only round to the review decision", async () => {
    const { store, handoffs, create, startAs, endRun } = await board();
    const card = await create("Fix the upload retry");
    await startAs("chef", card.id);
    await handoffs.resume(vi.fn());
    const reported = await endRun(card.id, { messages: reviewedDoneReport });
    const worktree = expectDefined(reported.metadata?.automation?.target?.worktree, "worktree");
    // What the import does with a round without commits: it drops the handoff and moves the card to review.
    await store.setNodeHandoff(card.id, { worktreePath: worktree.path });
    await moveEndedNodeRoundToReview(store, reported, Date.now());
    const reviewed = await store.get(card.id);
    expect(reviewed?.status).toBe("review");
    expect(reviewed?.metadata?.automation?.target?.worktree?.handoff).toBeUndefined();
    await store.move(card.id, "todo", undefined);

    await expect(startAs("chef", card.id)).rejects.toThrow(
      "This ticket's round reported; the operator or its review decides the next round, not an agent start.",
    );
  });

  it("refuses to start a ticket whose round was handed off", async () => {
    const { store, handoffs, create, startAs, endRun } = await board();
    const asked = await create("Fix the upload retry");
    await startAs("chef", asked.id);
    await handoffs.resume(vi.fn());
    expect((await endRun(asked.id, { messages: questionsReport })).status).toBe("review");
    await store.move(asked.id, "todo", undefined);

    await expect(startAs("chef", asked.id)).rejects.toThrow(
      "the operator or its review decides the next round",
    );
    const worktree = expectDefined(
      (await store.get(asked.id))?.metadata?.automation?.target?.worktree,
      "node worktree",
    );
    await store.setNodeHandoff(asked.id, {
      worktreePath: worktree.path,
      handoff: {
        phase: "published",
        headCommit: "b".repeat(40),
        importedAt: Date.now(),
        publishedAt: Date.now(),
        pullRequestUrl: "https://github.com/acme/app/pull/7",
      },
    });
    await expect(startAs("chef", asked.id)).rejects.toThrow(
      "the operator or its review decides the next round",
    );
    expect((await store.get(asked.id))?.startRequest).toBeUndefined();
  });

  it("counts a start whose run failed on its own without a round", async () => {
    const { handoffs, create, startAs, failRun } = await board();
    const crashed = await create("Fix the upload retry");
    await startAs("chef", crashed.id);
    await handoffs.resume(vi.fn());
    await failRun(crashed.id, "Claude CLI exited with code 1");

    await startAs("chef", (await create("Fix the upload timeout")).id);
    await expect(startAs("chef", (await create("Fix the upload size")).id)).rejects.toThrow(
      "allows chef 2 starts in 24 hours, and all are used",
    );
  });
});

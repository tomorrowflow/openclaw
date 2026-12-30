// Workboard tests cover a node ticket handing its grilling off to a grill session and back.
import { existsSync } from "node:fs";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkboardAutomationNudgeService } from "./automation-nudge.js";
import { redactOperatorCard } from "./card-redaction.js";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { nudgeContext } from "./lifecycle-sync.test-support.js";
import { grillBranchRef } from "./node-ticket-grill-session.js";
import { appendGrillLog, GRILL_LOG_FILE_NAME } from "./node-ticket-grill.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import {
  createNodeGateway,
  endedSession,
  finishNodeTicket,
  git,
  removeTempRoots,
  startNodeCard,
} from "./node-ticket.test-support.js";
import { cardRunId, cardSessionKey } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import {
  createWorkboardSqliteTestHarness,
  createWorkboardSqliteTestStore,
} from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

function reportMessages(report: Record<string, unknown>) {
  return [
    {
      role: "assistant",
      content: `Handing off.\n\n\`\`\`workboard-report\n${JSON.stringify(report)}\n\`\`\``,
    },
  ];
}

const HANDOFF =
  "**Researched:** `src/parser.ts` splits on newlines.\n\n**Settled:** scope is the parser only.\n\n**First question:** should the parser accept empty input? Recommended: yes, return `[]`.";
const RESULT = "**Settled:** empty input returns `[]`; `None` raises `TypeError`.";

const grillReport = reportMessages({ outcome: "grill", summary: HANDOFF });

async function endTurn(store: WorkboardStore, cardId: string, messages: unknown[]) {
  const card = await store.get(cardId);
  const runId = card ? cardRunId(card) : undefined;
  await syncWorkboardAgentEnded({
    store,
    event: { runId, success: true, messages },
    context: { runId, sessionKey: card ? cardSessionKey(card) : undefined },
    readSessions: endedSession(),
  });
}

/** A turn that ended on the card's own session after it handed the grilling off. */
async function cardSessionTurn(store: WorkboardStore, cardId: string, reply: string) {
  const card = await store.get(cardId);
  const now = Date.now() + 1000;
  await syncWorkboardAgentEnded({
    store,
    event: {
      runId: `chat-${now}`,
      success: true,
      durationMs: 500,
      messages: [
        { role: "user", content: "Yes, return []." },
        { role: "assistant", content: reply },
      ],
    },
    context: { runId: `chat-${now}`, sessionKey: card ? cardSessionKey(card) : undefined },
    now,
    readSessions: endedSession(),
  });
}

/**
 * A node ticket that handed its grilling off; `open` runs the handoff pass
 * that creates the grill session. The fake Gateway answers `chat.history`
 * with `history`, and starts no run in a grill session create while `failCreate` is set.
 */
async function grillingTicket(
  store = createWorkboardSqliteTestStore(),
  open = true,
  firstReport: unknown[] = grillReport,
) {
  const gateway = createNodeGateway();
  const answer = gateway.respond.getMockImplementation()!;
  let history: unknown[] = [];
  let failCreate: string | undefined;
  // Grill sessions the fake Gateway created, and whether a run started in each.
  const grillSessions = new Map<string, boolean>();
  gateway.respond.mockImplementation((method, params) => {
    if (method === "chat.history") {
      return { messages: history };
    }
    if (method === "sessions.create" && String(params?.key).includes(":grill-")) {
      grillSessions.set(String(params?.key), !failCreate);
    }
    if (method === "sessions.create" && String(params?.key).includes(":grill-") && failCreate) {
      return {
        ok: true,
        key: params?.key,
        runStarted: false,
        runError: { code: "UNAVAILABLE", message: failCreate },
      };
    }
    return answer(method, params);
  });
  const { card, sessionKey } = await startNodeCard(store, gateway);
  await endTurn(store, card.id, firstReport);
  // Whether the grill session runs a turn, as the session owner reports it; "unreadable" makes the read fail.
  let replying: boolean | "unreadable" = false;
  const readSessions = async (options: { sessionKey?: string }) => {
    if (replying === "unreadable") {
      throw new Error("sessions.describe returned an invalid lifecycle snapshot");
    }
    const key = options.sessionKey;
    // A grill session exists once created; a create that started no run leaves it idle.
    const ran = key?.includes(":grill-") ? grillSessions.get(key) : key !== undefined;
    const session =
      key === undefined || ran === undefined
        ? undefined
        : ran
          ? {
              key,
              hasActiveRun: replying,
              status: replying ? ("running" as const) : ("done" as const),
              updatedAt: Date.now(),
            }
          : { key, hasActiveRun: false };
    return { sessions: session ? [session] : [], complete: false };
  };
  const capture = createGatewayMethodCapture();
  (capture.api.runtime as { gateway: unknown }).gateway = gateway;
  registerWorkboardGatewayMethods({ api: capture.api, store, readSessions });
  const end = async () => {
    const respond = await capture.invoke("workboard.cards.grill.end", { id: card.id });
    return respond.mock.calls[0] as [boolean, unknown, { message?: string }?];
  };
  const warn = vi.fn();
  const handoffs = createNodeTicketHandoffs({
    store,
    runtime: gateway,
    config: () => ({}),
    github: { token: () => undefined },
    readSessions,
    start: async (cardId, queue) =>
      await dispatchAndStartWorkboardCards({
        store,
        subagent: { run: vi.fn() },
        nodeTickets: gateway,
        options: { cardId, queue },
      }),
  });
  if (open) {
    await handoffs.resume(warn);
  }
  const log = async () => {
    const attachmentId = worktreeOf(await store.get(card.id))?.grill?.attachmentId;
    const stored = attachmentId ? await store.getAttachment(attachmentId) : undefined;
    return stored ? Buffer.from(stored.contentBase64, "base64").toString("utf8") : undefined;
  };
  const creates = () =>
    gateway.respond.mock.calls.filter(([method]) => method === "sessions.create");
  const grillCreates = () =>
    creates().filter(([, params]) => String(params?.key).includes(":grill-"));
  const ticketLaunches = () =>
    creates().filter(([, params]) => !String(params?.key).includes(":grill-"));
  const brief = () => String(ticketLaunches().at(-1)?.[1]?.message).split("## Turn contract")[0];
  const grillDone = async (fromSessionKey: string | undefined, input: Record<string, unknown>) =>
    await createWorkboardTools({
      store,
      context: { agentId: "dev", ...(fromSessionKey ? { sessionKey: fromSessionKey } : {}) },
    })
      .find((tool) => tool.name === "workboard_grill_done")!
      .execute("grill-done", input);
  const grillQuestions = async () => {
    const respond = await capture.invoke("workboard.cards.grill.questions", { id: card.id });
    return respond.mock.calls[0] as [boolean, unknown, { message?: string }?];
  };
  return {
    store,
    gateway,
    card,
    sessionKey,
    end,
    grillQuestions,
    handoffs,
    warn,
    log,
    grillCreates,
    ticketLaunches,
    brief,
    grillDone,
    grillSessionKey: async () => worktreeOf(await store.get(card.id))?.grill?.sessionKey,
    setReplying: (value: typeof replying) => {
      replying = value;
    },
    setHistory: (messages: unknown[]) => {
      history = messages;
    },
    setFailCreate: (message: string | undefined) => {
      failCreate = message;
    },
  };
}

const worktreeOf = (card: WorkboardCard | undefined) =>
  card?.metadata?.automation?.target?.worktree;

// Log entries carry ISO times; the tests compare the log with them as <t>.
const untimed = (log: string | undefined) => log?.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<t>");
const HANDOFF_LOG = `## Handoff 1\n\n${HANDOFF}\n`;

afterEach(() => {
  removeTempRoots();
});

/** The grill session's opening message from the Gateway fake's recorded `sessions.create` calls. */
function grillMessage(respond: ReturnType<typeof createNodeGateway>["respond"]) {
  const create = respond.mock.calls.find(
    ([method, params]) => method === "sessions.create" && String(params?.key).includes(":grill-"),
  );
  return String(create?.[1]?.message);
}

describe("node ticket grill session's view of the ticket branch", () => {
  it("copies the branch into the host clone and names the copy in the grill prompt", async () => {
    const ticket = await finishNodeTicket({ messages: grillReport });
    const ref = grillBranchRef(ticket.card.id);

    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(git(ticket.repos.hostRepo, "rev-parse", ref)).toBe(
      git(ticket.worktree, "rev-parse", "HEAD"),
    );
    expect(git(ticket.repos.hostRepo, "show", `${ref}:parser.py`)).toBe("ok");
    expect(grillMessage(ticket.gateway.respond)).toContain(`is copied into it as \`${ref}\``);
    expect(existsSync(`${ticket.worktree}.bundle`)).toBe(false);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
  });

  it("still opens the grill session when the copy fails, and says why", async () => {
    const ticket = await finishNodeTicket({ messages: grillReport });
    git(ticket.worktree, "checkout", "-q", "--detach");
    git(ticket.repos.target.repoPath, "branch", "-q", "-D", `factory/${ticket.card.id}`);

    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).toHaveBeenCalledWith(
      expect.stringContaining(`could not copy card ${ticket.card.id}'s ticket branch`),
    );
    expect(grillMessage(ticket.gateway.respond)).toMatch(
      /on the node and could not be copied here \(.+\)\. Use the handoff and the card's comments instead\./,
    );
    expect(worktreeOf(await ticket.store.get(ticket.card.id))?.grill?.sessionKey).toBeDefined();
  });
});

describe("node ticket grilling handoff", () => {
  it("logs the handoff and opens a normal grill session of the card's agent on the Gateway", async () => {
    const ticket = await grillingTicket(undefined, false);
    const { store, card } = ticket;
    expect(ticket.ticketLaunches()[0]?.[1]?.message).toContain(
      "Do not grill in this session: Workboard hands the grilling to a new session",
    );

    const handed = await store.get(card.id);
    expect(handed?.status).toBe("review");
    expect(handed?.metadata?.claim).toBeUndefined();
    expect(worktreeOf(handed)?.handoff).toMatchObject({ phase: "grilling" });
    expect(worktreeOf(handed)?.grill).toEqual({
      status: "open",
      rounds: 1,
      attachmentId: expect.any(String),
    });
    expect(handed?.metadata?.attachments).toEqual([
      expect.objectContaining({ fileName: GRILL_LOG_FILE_NAME, mimeType: "text/markdown" }),
    ]);
    expect(await ticket.log()).toBe(HANDOFF_LOG);

    await ticket.handoffs.resume(ticket.warn);
    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(ticket.grillCreates()).toHaveLength(1);
    const [, params] = ticket.grillCreates()[0]!;
    const key = `agent:dev:grill-${card.id.slice(0, 8)}-1`;
    expect(params).toEqual({
      key,
      agentId: "dev",
      displayName: "Grill Fix the parser",
      category: "Grilling",
      message: expect.any(String),
    });
    expect(params?.message).toContain(
      "Grill the operator on this Workboard ticket: Fix the parser",
    );
    expect(params?.message).toContain(HANDOFF);
    expect(params?.message).toContain("Follow the `grilling` skill");
    expect(params?.message).toMatch(
      /The repository is checked out at `[^`]+`\. The ticket branch `[^`]+` has no commits yet\./,
    );
    expect(params?.message).toContain("Do not build anything");
    expect(params?.message).toContain("Call `workboard_grill_done`");

    const opened = await store.get(card.id);
    expect(opened?.status).toBe("review");
    expect(worktreeOf(opened)?.grill).toMatchObject({ status: "open", sessionKey: key });
    expect(redactOperatorCard(opened!, false)).toMatchObject({
      stage: { kind: "grilling", round: 1 },
      grill: { status: "open", rounds: 1, sessionKey: key },
    });
    expect(opened?.metadata?.comments?.at(-1)?.body).toBe(
      `**Grilling 1** runs in its own session, Grill Fix the parser (\`${key}\`). Open it from the card's Grilling tab; the result comes back here when the grilling ends.`,
    );
    expect(await ticket.log()).toBe(HANDOFF_LOG);
    expect(ticket.ticketLaunches()).toHaveLength(1);
  });

  it("blocks the card when its grill session cannot start, and retries after a move to todo", async () => {
    const ticket = await grillingTicket(undefined, false);
    ticket.setFailCreate("agent dev is not configured");

    await ticket.handoffs.resume(ticket.warn);

    const blocked = await ticket.store.get(ticket.card.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.metadata?.comments?.at(-1)?.body).toBe(
      "The grill session could not start: agent dev is not configured\nFix the cause, then move the card to todo to try again.",
    );
    expect(worktreeOf(blocked)?.grill?.sessionKey).toBeUndefined();

    ticket.setFailCreate(undefined);
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);
    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.grillCreates()).toHaveLength(2);
    const retried = await ticket.store.get(ticket.card.id);
    expect(retried?.status).toBe("review");
    expect(worktreeOf(retried)?.grill?.sessionKey).toBe(
      `agent:dev:grill-${ticket.card.id.slice(0, 8)}-1`,
    );
  });

  it("adopts a grill session that ran its handoff but was not recorded, without sending the handoff again", async () => {
    const ticket = await grillingTicket(undefined, false);
    vi.spyOn(ticket.store, "setNodeGrillSession").mockResolvedValueOnce(undefined);

    await ticket.handoffs.resume(ticket.warn);

    const key = `agent:dev:grill-${ticket.card.id.slice(0, 8)}-1`;
    expect(ticket.warn).toHaveBeenCalledWith(
      `workboard: grill session ${key} of card ${ticket.card.id} was not recorded; the card's grilling changed while it was created`,
    );
    expect(await ticket.grillSessionKey()).toBeUndefined();

    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.grillCreates()).toHaveLength(1);
    expect(await ticket.grillSessionKey()).toBe(key);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
  });

  it("opens the grill session on the card when the full log dropped its handoff", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: RESULT });
    await ticket.handoffs.resume(ticket.warn);
    await endTurn(
      store,
      card.id,
      reportMessages({ outcome: "grill", summary: "h".repeat(300_000) }),
    );
    await ticket.handoffs.resume(ticket.warn);
    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: RESULT });
    await ticket.handoffs.resume(ticket.warn);
    await endTurn(store, card.id, grillReport);
    expect(await ticket.log(), "the full log dropped handoff 3").not.toContain("## Handoff 3");

    await ticket.handoffs.resume(ticket.warn);

    const opened = await store.get(card.id);
    expect(opened?.status).toBe("review");
    expect(await ticket.grillSessionKey()).toBe(`agent:dev:grill-${card.id.slice(0, 8)}-3`);
    const message = String(ticket.grillCreates().at(-1)?.[1]?.message);
    expect(message).toContain(
      "but the card's grilling log (`grilling.md`) reached its size limit, which cut the handoff. Read the card with `workboard_read` and the grilling log",
    );
    expect(message).not.toContain(HANDOFF);
  });

  it("blocks a grill report without a handoff", async () => {
    const store = createWorkboardSqliteTestStore();
    const { card } = await startNodeCard(store, createNodeGateway());

    await endTurn(store, card.id, reportMessages({ outcome: "grill", question: "Empty input?" }));

    const blocked = await store.get(card.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.metadata?.comments?.at(-1)?.body).toContain(
      "The ticket session's grill report has no handoff in `summary`.",
    );
  });

  it("blocks a grill report whose handoff could not be recorded", async () => {
    const store = createWorkboardSqliteTestStore();
    const { card } = await startNodeCard(store, createNodeGateway());
    vi.spyOn(store, "recordNodeGrillHandoff").mockResolvedValue(undefined);

    await endTurn(store, card.id, grillReport);

    const blocked = await store.get(card.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.metadata?.claim).toBeUndefined();
    expect(blocked?.metadata?.comments?.at(-1)?.body).toContain(
      "Handed off a grilling, but the card's node worktree changed before it could be recorded",
    );
  });

  it("ignores a turn on the card's own session while grilling", async () => {
    const ticket = await grillingTicket();
    const before = await ticket.store.get(ticket.card.id);

    await cardSessionTurn(
      ticket.store,
      ticket.card.id,
      `Agreed.\n\n\`\`\`workboard-report\n${JSON.stringify({ outcome: "done", summary: "x", proof: [{ status: "passed" }] })}\n\`\`\``,
    );

    const after = await ticket.store.get(ticket.card.id);
    expect(after?.status).toBe("review");
    expect(worktreeOf(after)?.grill).toEqual(worktreeOf(before)?.grill);
    expect(after?.metadata?.comments).toEqual(before?.metadata?.comments);
    expect(after?.metadata?.proof ?? []).toEqual([]);
    expect(await ticket.log()).toBe(HANDOFF_LOG);
  });

  it("bounces a move to todo while grilling back to review once", async () => {
    const ticket = await grillingTicket();

    for (const attempt of [1, 2]) {
      await ticket.store.move(ticket.card.id, "todo", undefined);
      await ticket.handoffs.resume(ticket.warn);
      expect((await ticket.store.get(ticket.card.id))?.status, `todo move ${attempt}`).toBe(
        "review",
      );
    }
    const notices = ((await ticket.store.get(ticket.card.id))?.metadata?.comments ?? []).filter(
      (comment) => comment.body.startsWith("Moved to todo"),
    );
    expect(notices.map((comment) => comment.body)).toEqual([
      "Moved to todo while grilling; the grilling goes on in its grill session, which the card names once it is open. Finish it there, or choose End grilling on the card to let the agent continue with the grill session's last reply, if it has one.",
    ]);
    expect(ticket.ticketLaunches()).toHaveLength(1);
    expect(ticket.grillCreates()).toHaveLength(1);
  });

  it("wakes the board automation for a questions round but not for a grilling handoff", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "default", automationJobId: "job-review" });
    const request = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const service = createWorkboardAutomationNudgeService({ store });
    await service.start(nudgeContext(request));
    try {
      const end = async (messages: unknown[]) => {
        const { sessionKey, runId } = await startNodeCard(store);
        await syncWorkboardAgentEnded({
          store,
          event: { runId, success: true, messages },
          context: { runId, sessionKey },
          readSessions: endedSession(),
          onMatched: service.nudge,
        });
      };

      await end(grillReport);
      expect(request).not.toHaveBeenCalled();
      await end(reportMessages({ outcome: "needs_input", summary: "Two fit", questions: ["Q1"] }));
      expect(request).toHaveBeenCalledOnce();
    } finally {
      service.stop();
    }
  });

  it("wakes the board automation for a node ticket turn only while a ticket waits on it, or for an operator comment", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "default", automationJobId: "job-review" });
    const request = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const service = createWorkboardAutomationNudgeService({ store });
    // Each step starts the service afresh, which ends the previous step's cooldown.
    const restart = async () => {
      service.stop();
      await service.start(nudgeContext(request));
    };
    const end = async (messages: unknown[]) => {
      const { card, sessionKey, runId } = await startNodeCard(store);
      await syncWorkboardAgentEnded({
        store,
        event: { runId, success: true, messages },
        context: { runId, sessionKey },
        readSessions: endedSession(),
        onMatched: service.nudge,
      });
      return card;
    };
    try {
      await restart();
      const blocked = await end(reportMessages({ outcome: "blocked", summary: "Gave up." }));
      expect((await store.get(blocked.id))?.status).toBe("blocked");
      expect(request).not.toHaveBeenCalled();

      await restart();
      await service.nudge({ cards: [blocked], operatorComment: true });
      expect(request).toHaveBeenCalledOnce();

      await restart();
      const asked = await end(
        reportMessages({ outcome: "needs_input", summary: "Two fit", questions: ["Q1"] }),
      );
      expect(request).toHaveBeenCalledTimes(2);

      // Escalated questions wait for the operator, so nothing on the board needs the job.
      await store.escalateNodeTicketQuestions(asked.id);
      await restart();
      await service.nudge({ cards: [blocked] });
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      service.stop();
    }
  });
});

describe("Grill this on a questions round", () => {
  const questionsReport = reportMessages({
    outcome: "needs_input",
    summary: "Two shapes fit.",
    questions: [
      "**Q1 – Empty input:** return `[]`? ➡️ yes",
      "**Q2 – None:** raise `TypeError`? ➡️ yes",
    ],
  });

  it("hands the questions round and later comments to a grill session, then resumes the ticket with its result", async () => {
    const ticket = await grillingTicket(undefined, true, questionsReport);
    const { store, card } = ticket;
    await store.addComment(card.id, { body: "Q2 depends on the caller; ask me." });

    const [ok, result] = await ticket.grillQuestions();

    expect(ok).toBe(true);
    expect(result).toMatchObject({ card: { status: "review", stage: { kind: "grilling" } } });
    const log = await ticket.log();
    expect(log).toMatch(/^## Handoff 1\n\nThe ticket session stopped with open questions/);
    expect(log).toContain("**Q1 – Empty input:** return `[]`? ➡️ yes");
    expect(log).toContain("Q2 depends on the caller; ask me.");

    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(ticket.grillCreates()).toHaveLength(1);
    expect(ticket.grillCreates()[0]?.[1]?.message).toContain("**Q2 – None:** raise `TypeError`?");

    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: RESULT });
    await ticket.handoffs.resume(ticket.warn);

    expect((await store.get(card.id))?.status).toBe("running");
    expect(ticket.ticketLaunches().at(-1)?.[1]).toMatchObject({ key: ticket.sessionKey });
    expect(ticket.brief()).toContain(`## Grilling ended`);
    expect(ticket.brief()).toContain(RESULT);
  });

  it("refuses Grill this unless the card waits on a questions round", async () => {
    const ticket = await grillingTicket();

    const [ok, , error] = await ticket.grillQuestions();

    expect(ok).toBe(false);
    expect(error?.message).toContain("This card does not wait on a questions round");
    expect(await ticket.log()).toBe(HANDOFF_LOG);
  });
});

describe("grilling result from the grill session", () => {
  it("takes the result handoff from the grill session and resumes the ticket session with it", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    const grillKey = await ticket.grillSessionKey();

    const result = await ticket.grillDone(grillKey, { handoff: RESULT });

    expect(result.details).toMatchObject({ card: { id: card.id, status: "todo" } });
    const ended = await store.get(card.id);
    expect(ended?.status).toBe("todo");
    expect(worktreeOf(ended)?.grill).toEqual({
      status: "closed",
      rounds: 1,
      attachmentId: expect.any(String),
      sessionKey: grillKey,
      pending: { kind: "end", at: expect.any(Number) },
    });
    expect(untimed(await ticket.log())).toBe(
      `${HANDOFF_LOG}\n## Result\n\n**settled in the grill session** (<t>)\n\n${RESULT}\n`,
    );

    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    expect((await store.get(card.id))?.status).toBe("running");
    expect(ticket.ticketLaunches()).toHaveLength(2);
    expect(ticket.ticketLaunches().at(-1)?.[1]).toMatchObject({ key: ticket.sessionKey });
    expect(ticket.brief()).toContain(
      `## Grilling ended\nThe grilling you handed off ended. Its result is below and in the card's grilling log (\`grilling.md\`).\n\nResult:\n\n${RESULT}\n\nNow carry out the ticket`,
    );

    await endTurn(
      store,
      card.id,
      reportMessages({
        outcome: "done",
        headline: "Parser only.",
        summary: "Parser returns [].",
        proof: [{ command: "pytest", status: "passed" }],
      }),
    );

    const done = await store.get(card.id);
    expect(worktreeOf(done)).toMatchObject({
      handoff: { phase: "pending" },
      grill: { status: "closed", rounds: 1 },
    });
    expect(worktreeOf(done)?.grill?.pending).toBeUndefined();
  });

  it("hands a result over 8000 characters to the resumed ticket whole", async () => {
    const ticket = await grillingTicket();
    const long = `${"Decision line.\n".repeat(700)}Last line of the result.`;
    expect(long.length).toBeGreaterThan(9000);

    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: long });
    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.brief()).toContain(`Result:\n\n${long}\n\nNow carry out the ticket`);
    expect(ticket.brief()).not.toContain("chars dropped");
  });

  it("refuses a result from any session but the card's grill session", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;

    for (const from of [ticket.sessionKey, "agent:dev:intake-server-20261018", undefined]) {
      await expect(ticket.grillDone(from, { handoff: RESULT }), String(from)).rejects.toThrow(
        "No grilling runs in this session: only the grill session Workboard created for a card's live grilling can hand its result back.",
      );
      await expect(
        ticket.grillDone(from, { cardId: card.id, handoff: RESULT }),
        String(from),
      ).rejects.toThrow("No grilling runs in this session");
    }

    const waiting = await store.get(card.id);
    expect(waiting?.status).toBe("review");
    expect(worktreeOf(waiting)?.grill).toMatchObject({ status: "open" });
    expect(await ticket.log()).toBe(HANDOFF_LOG);
  });

  it("refuses a second result after the grilling ended", async () => {
    const ticket = await grillingTicket();
    const grillKey = await ticket.grillSessionKey();
    await ticket.grillDone(grillKey, { handoff: RESULT });

    await expect(ticket.grillDone(grillKey, { handoff: "Again." })).rejects.toThrow(
      "No grilling runs in this session",
    );
  });
});

describe("grilling ended by the operator", () => {
  it("takes the grill session's last reply as the result of End grilling", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    ticket.setHistory([
      { role: "user", content: "Let's wrap up." },
      { role: "assistant", content: [{ type: "text", text: RESULT }] },
      { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
    ]);

    const [ok, result] = await ticket.end();

    expect(ok).toBe(true);
    expect(result).toMatchObject({ card: { status: "todo" } });
    expect(ticket.gateway.respond).toHaveBeenCalledWith("chat.history", {
      sessionKey: await ticket.grillSessionKey(),
      limit: 20,
    });
    expect(untimed(await ticket.log())).toBe(
      `${HANDOFF_LOG}\n## Result\n\n**ended by the operator** (<t>)\n\n${RESULT}\n`,
    );
    expect((await ticket.end())[2]?.message).toContain("This card is not grilling");

    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    expect((await store.get(card.id))?.status).toBe("running");
    expect(ticket.ticketLaunches().at(-1)?.[1]).toMatchObject({ key: ticket.sessionKey });
    expect(ticket.brief()).toContain(
      `The operator ended the grilling, so the result is the grill session's last reply. It may be an open question rather than a decision; do not treat a question in it as settled. Carry out what it decides, and end with \`needs_input\` for a question that blocks the ticket.\n\nResult:\n\n${RESULT}\n`,
    );
  });

  it("ends without a result when the grill session has not replied", async () => {
    const ticket = await grillingTicket();

    expect((await ticket.end())[0]).toBe(true);
    await ticket.handoffs.resume(ticket.warn);

    expect(untimed(await ticket.log())).toMatch(
      /\n## Result\n\n\*\*ended by the operator\*\* \(<t>\)\n\nNo result was handed back\.\n$/,
    );
    expect(ticket.brief()).toContain(
      "The grilling ended without a result; carry out the ticket with what you know.",
    );
  });

  it("refuses End grilling while the grill session replies, and when it cannot read it", async () => {
    const ticket = await grillingTicket();
    ticket.setReplying(true);

    const [ok, , error] = await ticket.end();

    expect(ok).toBe(false);
    expect(error?.message).toBe(
      "The agent is still replying in the grill session; end the grilling when it has answered.",
    );
    ticket.setReplying("unreadable");
    expect((await ticket.end())[2]?.message).toBe(
      "Could not read the grill session; try End grilling again. | sessions.describe returned an invalid lifecycle snapshot",
    );
    const waiting = await ticket.store.get(ticket.card.id);
    expect(waiting?.status).toBe("review");
    expect(worktreeOf(waiting)?.grill).toMatchObject({ status: "open" });

    ticket.setReplying(false);
    expect((await ticket.end())[0]).toBe(true);
  });

  it("ends a grilling moved to done with the last reply once the grill session answered", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    ticket.setReplying(true);

    await store.move(card.id, "done", undefined);
    await ticket.handoffs.resume(ticket.warn);

    const moved = await store.get(card.id);
    expect(moved?.status).toBe("done");
    expect(worktreeOf(moved)?.grill).toMatchObject({ status: "open" });
    expect(ticket.ticketLaunches()).toHaveLength(1);

    ticket.setHistory([{ role: "assistant", content: RESULT }]);
    ticket.setReplying(false);
    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    const resumed = await store.get(card.id);
    expect(resumed?.status, "the same pass resumes the session").toBe("running");
    expect(worktreeOf(resumed)?.grill).toMatchObject({
      status: "closed",
      pending: { kind: "end" },
    });
    expect(untimed(await ticket.log())).toBe(
      `${HANDOFF_LOG}\n## Result\n\n**ended by the operator** (<t>)\n\n${RESULT}\n`,
    );
    expect(ticket.ticketLaunches()).toHaveLength(2);
    expect(ticket.brief()).toContain(`Result:\n\n${RESULT}\n`);
  });

  it("resumes a grilling settled in its grill session that the operator moved to done before it started", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: RESULT });

    await store.move(card.id, "done", undefined);
    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.warn).not.toHaveBeenCalled();
    expect((await store.get(card.id))?.status).toBe("running");
    expect(ticket.brief()).toContain(`Result:\n\n${RESULT}\n`);
  });

  it("never takes a turn that started before the relaunch as the relaunched round's report", async () => {
    const ticket = await grillingTicket();
    const { store, card, gateway } = ticket;
    expect((await ticket.end())[0]).toBe(true);
    // The relaunch waits in sessions.create while an earlier turn on the card session ends.
    const answer = gateway.respond.getMockImplementation()!;
    const relaunching = createDeferred<void>();
    const released = createDeferred<void>();
    gateway.respond.mockImplementation((method, params) =>
      method === "sessions.create"
        ? (async () => {
            relaunching.resolve();
            await released.promise;
            return answer(method, params);
          })()
        : answer(method, params),
    );

    const resuming = ticket.handoffs.resume(ticket.warn);
    await relaunching.promise;
    expect(cardRunId((await store.get(card.id))!)).toMatch(new RegExp(`^workboard:${card.id}:`));
    const now = Date.now() + 1000;
    await syncWorkboardAgentEnded({
      store,
      event: {
        runId: "earlier-turn",
        success: true,
        durationMs: 60_000,
        messages: [{ role: "assistant", content: "That settles it." }],
      },
      context: { runId: "earlier-turn", sessionKey: ticket.sessionKey },
      now,
      readSessions: endedSession(),
    });
    released.resolve();
    await resuming;

    expect(ticket.warn).not.toHaveBeenCalled();
    const relaunched = await store.get(card.id);
    expect(relaunched?.status).toBe("running");
    // The relaunch's own accepted run is linked, never the earlier turn.
    const launch = relaunched?.metadata?.automation?.launch;
    expect(launch?.phase).toBe("accepted");
    expect(cardRunId(relaunched!), "the earlier run is not linked to the round").toBe(
      launch?.phase === "accepted" ? launch.acceptedRunId : undefined,
    );
    expect(cardRunId(relaunched!)).not.toBe("earlier-turn");
  });

  it("names the grilling result when its start waits or fails", async () => {
    const waiting = await grillingTicket();
    waiting.store.nodeTicketConcurrency = 1;
    await startNodeCard(waiting.store, waiting.gateway);
    await waiting.end();
    await waiting.handoffs.resume(waiting.warn);
    expect((await waiting.store.get(waiting.card.id))?.metadata?.comments?.at(-1)?.body).toMatch(
      /^The grilling result waits for a node-ticket slot;/,
    );

    const failing = await grillingTicket();
    await failing.end();
    await createNodeTicketHandoffs({
      store: failing.store,
      runtime: failing.gateway,
      config: () => ({}),
      github: { token: () => undefined },
      start: async () => ({ startFailures: [{ error: "node offline" }] }),
    }).resume(failing.warn);
    const blocked = await failing.store.get(failing.card.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.metadata?.comments?.at(-1)?.body).toContain(
      "The grilling result could not start: node offline",
    );
  });

  it("clears the pending end when the resumed round's done report is refused for its proof", async () => {
    const ticket = await grillingTicket();
    await ticket.end();
    await ticket.handoffs.resume(ticket.warn);
    const ended = await ticket.log();

    await endTurn(
      ticket.store,
      ticket.card.id,
      reportMessages({
        outcome: "done",
        headline: "Empty input returns [].",
        summary: "Parser returns [].",
        proof: [{ command: "pytest", status: "failed" }],
      }),
    );

    const blocked = await ticket.store.get(ticket.card.id);
    expect(blocked?.status).toBe("blocked");
    expect(worktreeOf(blocked)?.grill).toEqual({
      status: "closed",
      rounds: 1,
      attachmentId: expect.any(String),
      sessionKey: await ticket.grillSessionKey(),
    });
    expect(await ticket.log()).toBe(ended);
  });

  it("does not present an earlier result when the full log dropped the latest end", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: "Old result." });
    await ticket.handoffs.resume(ticket.warn);
    await endTurn(
      store,
      card.id,
      reportMessages({ outcome: "grill", summary: "h".repeat(300_000) }),
    );
    await ticket.handoffs.resume(ticket.warn);

    expect((await ticket.end())[0]).toBe(true);
    await ticket.handoffs.resume(ticket.warn);

    expect(ticket.grillCreates()).toHaveLength(2);
    expect(ticket.grillCreates().at(-1)?.[1]?.key).toBe(`agent:dev:grill-${card.id.slice(0, 8)}-2`);
    expect(ticket.brief()).toContain("The result could not be read from the grilling log.");
    expect(ticket.brief()).not.toContain("Old result.");
  });
});

describe("grilling log ownership", () => {
  it("keeps the log through the metadata budget and the attachment cap", async () => {
    const ticket = await grillingTicket();
    const { store, card } = ticket;
    const logId = worktreeOf(await store.get(card.id))?.grill?.attachmentId;
    const attachmentIds = async () =>
      (await store.get(card.id))?.metadata?.attachments?.map((entry) => entry.id);
    for (let index = 0; index < 20; index += 1) {
      await store.addAttachment(card.id, {
        fileName: `note-${index}.txt`,
        mimeType: "text/plain",
        contentBase64: Buffer.from(`note ${index}`).toString("base64"),
      });
    }
    expect(await attachmentIds()).toHaveLength(20);
    expect(await attachmentIds()).toContain(logId);

    for (let index = 0; index < 14; index += 1) {
      await store.addComment(card.id, { body: `${index} ${"x".repeat(1900)}` });
    }
    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: RESULT });
    expect(await attachmentIds()).toContain(logId);
    expect(await ticket.log()).toMatch(/^## Handoff 1\n/);
  });

  it("keeps a result the grill session hands back while another writer changed the card", async () => {
    let interfere = false;
    const harness = createWorkboardSqliteTestHarness({
      beforeCardWrite: async (key) => {
        if (!interfere) {
          return;
        }
        interfere = false;
        const entry = (await harness.stores.cards.lookup(key))!;
        await harness.stores.cards.register(key, {
          ...entry,
          card: {
            ...entry.card,
            title: "Renamed on another Gateway",
            updatedAt: entry.card.updatedAt + 1,
          },
        });
      },
    });
    const ticket = await grillingTicket(harness.store);

    interfere = true;
    await ticket.grillDone(await ticket.grillSessionKey(), { handoff: RESULT });

    const card = await ticket.store.get(ticket.card.id);
    expect(card?.title).toBe("Renamed on another Gateway");
    expect(card?.status).toBe("todo");
    expect(await ticket.log()).toContain(RESULT);
    expect(card?.metadata?.attachments?.[0]?.byteSize).toBe(
      Buffer.byteLength((await ticket.log())!),
    );
  });

  it("refuses to delete the grilling log", async () => {
    const ticket = await grillingTicket();
    const capture = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api: capture.api, store: ticket.store });
    const attachmentId = worktreeOf(await ticket.store.get(ticket.card.id))?.grill?.attachmentId;

    const respond = await capture.invoke("workboard.cards.attachments.delete", {
      id: ticket.card.id,
      attachmentId,
    });

    expect(respond.mock.calls[0]?.[2]?.message).toContain(
      "grilling.md is this card's grilling log and cannot be deleted",
    );
    expect(await ticket.log()).toMatch(/^## Handoff 1\n/);
  });

  it("cuts an entry that would pass the size limit and says so, then stays as it is", () => {
    const full = appendGrillLog("## Handoff 1\n", "é".repeat(400), 300);

    expect(Buffer.byteLength(full)).toBeLessThanOrEqual(300);
    expect(full).toMatch(/^## Handoff 1\n\né+\n\n\(The grilling log reached its size limit/);
    expect(appendGrillLog(full, "## Handoff 2", 300)).toBe(full);
  });
});

// Workboard tests cover a board's operator delegate: the agent that decides rung a rounds for the operator.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkboardAutomationNudgeService } from "./automation-nudge.js";
import { nudgeContext } from "./lifecycle-sync.test-support.js";
import { nodeTicketTarget } from "./node-ticket.js";
import {
  finishNodeTicket,
  git,
  importNodeRound,
  postVerdict,
  removeTempRoots,
} from "./node-ticket.test-support.js";
import { publishedReviewRounds } from "./review-decisions.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

afterEach(() => {
  removeTempRoots();
});

const CHEF = { agentId: "chef", automationJobId: "job-chef" };

function agentTool(store: WorkboardStore, agentId: string, name: string) {
  const tools = createWorkboardTools({ store, context: { agentId } });
  return expectDefined(
    tools.find((tool) => tool.name === name),
    name,
  );
}

const move = (store: WorkboardStore, agentId: string, id: string, status: string) =>
  agentTool(store, agentId, "workboard_move").execute("move", { id, status });

const comment = (store: WorkboardStore, agentId: string, id: string, body: string) =>
  agentTool(store, agentId, "workboard_comment").execute("comment", { id, body });

/** A rung a node ticket with its round imported and a board that delegates to chef. */
async function delegatedRound() {
  const ticket = await finishNodeTicket({});
  const { store, repos, github, handoffs, warn } = ticket;
  await handoffs.resume(warn);
  await store.upsertBoard({ id: "default", orchestration: { operatorDelegate: CHEF } });
  git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  github.tokens.set("acme/app", "token-app");
  github.openPulls.push("https://github.com/acme/app/pull/7");
  return ticket;
}

function lastBrief(gateway: Awaited<ReturnType<typeof finishNodeTicket>>["gateway"]): string {
  const message = gateway.respond.mock.calls.findLast(
    ([method]) => method === "sessions.create",
  )?.[1]?.message;
  return String(message).split("## Turn contract")[0] ?? "";
}

describe("Workboard operator delegate", () => {
  it("keeps the operator delegate operator-set: saved, carried, refused when invalid, cleared with null", async () => {
    const store = createWorkboardSqliteTestStore();
    const delegate = async () =>
      (await store.listBoards()).boards.find((board) => board.id === "app")?.orchestration
        ?.operatorDelegate;
    await store.upsertBoard({ id: "app", orchestration: { operatorDelegate: CHEF } });
    await store.upsertBoard({ id: "app", orchestration: { classRungs: { docs: { rung: "b" } } } });
    await expect(delegate()).resolves.toEqual(CHEF);

    // Agent tools act as `agent:<canonical id>`, so "Chef" would never match.
    for (const agentId of ["a b", "Chef"]) {
      await expect(
        store.upsertBoard({ id: "app", orchestration: { operatorDelegate: { agentId } } }),
      ).rejects.toThrow("operatorDelegate needs a canonical agentId");
    }
    await expect(delegate()).resolves.toEqual(CHEF);

    await store.upsertBoard({ id: "app", orchestration: { operatorDelegate: null } });
    await expect(delegate()).resolves.toBeUndefined();
  });

  it("decides a rung a round as the operator with a notice, refuses other agents, and reworks the published round", async () => {
    const { store, card, handoffs, warn, gateway } = await delegatedRound();

    await expect(move(store, "dev", card.id, "done")).rejects.toThrow(
      "Rung a: the operator accepts unclassified tickets.",
    );
    // The operator's readiness gate, not the agent's request for a verdict;
    // the delegate's own verdict does not clear it.
    const unready = "The board automation hasn't posted its verdict on this round yet";
    await expect(move(store, "chef", card.id, "done")).rejects.toThrow(unready);
    await comment(store, "chef", card.id, "Verdict: accept");
    await expect(move(store, "chef", card.id, "done")).rejects.toThrow(unready);
    await postVerdict(store, card.id, "Verdict: accept");
    await move(store, "chef", card.id, "done");

    const decided = expectDefined(await store.get(card.id), "decided card");
    expect(decided.status).toBe("done");
    expect(nodeTicketTarget(decided)?.worktree?.handoff).toEqual({
      phase: "imported",
      headCommit: expect.any(String),
      importedAt: expect.any(Number),
      delegatedTo: "agent:chef",
    });
    const notice = expectDefined(decided.metadata?.comments?.at(-1), "notice");
    expect(notice).toEqual({
      id: expect.any(String),
      body: "Accepted by chef for the operator (board delegation).",
      createdAt: expect.any(Number),
    });
    expect(decided.reviewDecisions?.at(-1)).toMatchObject({
      kind: "operator_decision",
      outcome: "accept",
      actor: "operator",
      delegate: "agent:chef",
      commentId: notice.id,
    });
    expect(decided.reviewDecisions?.at(-1)).not.toHaveProperty("sampled");

    await handoffs.resume(warn);
    const published = expectDefined(await store.get(card.id), "published card");
    expect(publishedReviewRounds(published)).toEqual([
      expect.objectContaining({ round: 0, verdict: "accept", delegated: true }),
    ]);
    expect(publishedReviewRounds(published)[0]).not.toHaveProperty("decidedBy");

    await comment(store, "chef", card.id, "Rename the flag to --strict.");
    await move(store, "chef", card.id, "todo");
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    const reworking = await store.get(card.id);
    expect(reworking?.status).toBe("running");
    expect(nodeTicketTarget(expectDefined(reworking, "card"))?.worktree?.rework).toMatchObject({
      round: 1,
    });
    expect(lastBrief(gateway)).toContain("Rename the flag to --strict.");
    expect(lastBrief(gateway)).not.toContain("board delegation");
  });

  it("sends a rung a round back for rework from review with its feedback, never the notice", async () => {
    const { store, card, handoffs, warn, gateway } = await delegatedRound();
    await postVerdict(store, card.id, "Verdict: rework: the flag name is wrong");
    // Without it the round went to backlog and chef reported it reworking (GLB-1.67).
    await expect(move(store, "chef", card.id, "todo")).rejects.toThrow(
      "A rework needs its review comment first",
    );
    expect((await store.get(card.id))?.status).toBe("review");
    await comment(store, "chef", card.id, "Rework as recommended: rename the flag.");

    await move(store, "chef", card.id, "todo");
    await handoffs.resume(warn);
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    const reworking = expectDefined(await store.get(card.id), "reworking card");
    expect(reworking.status).toBe("running");
    expect(publishedReviewRounds(reworking)).toEqual([
      expect.objectContaining({ round: 0, verdict: "rework", delegated: true }),
    ]);
    expect(reworking.reviewDecisions?.findLast((row) => row.kind === "operator_decision")).toEqual(
      expect.objectContaining({ outcome: "rework", actor: "operator", delegate: "agent:chef" }),
    );
    expect(lastBrief(gateway)).toContain("Rework as recommended: rename the flag.");
    expect(lastBrief(gateway)).not.toContain("board delegation");
  });

  it("leaves the accept of a pull request that changes a flow report to the operator", async () => {
    const ticket = await finishNodeTicket({
      files: { "docs/flows/dictation.html": "<p>flow</p>" },
      beforeCommit: (worktree) => mkdirSync(path.join(worktree, "docs/flows"), { recursive: true }),
    });
    const { store, card, handoffs, warn } = ticket;
    await handoffs.resume(warn);
    await store.upsertBoard({ id: "default", orchestration: { operatorDelegate: CHEF } });
    await postVerdict(store, card.id, "Verdict: accept");

    await expect(move(store, "chef", card.id, "done")).rejects.toThrow(
      "This pull request changes a flow report (docs/flows/dictation.html), so the operator decides it.",
    );
    expect((await store.get(card.id))?.status).toBe("review");
  });

  it("leaves the delegate an agent under rung b rules", async () => {
    const { store, card, handoffs, warn } = await finishNodeTicket({ docsRung: "b" });
    await handoffs.resume(warn);
    await store.upsertBoard({ id: "default", orchestration: { operatorDelegate: CHEF } });

    await expect(move(store, "chef", card.id, "done")).rejects.toThrow(
      "Post `Verdict: accept` or `Verdict: rework: <finding>` as a comment first",
    );
    await postVerdict(store, card.id, "Verdict: accept");
    await move(store, "chef", card.id, "done");

    const handoff = nodeTicketTarget(expectDefined(await store.get(card.id), "card"))?.worktree
      ?.handoff;
    expect(handoff).toMatchObject({ decidedBy: "agent:chef", sampled: expect.any(Boolean) });
    expect(handoff).not.toHaveProperty("delegatedTo");
  });

  it("runs the delegate's job once when a verdict makes a rung a round decidable, never at rung b", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({
      id: "default",
      automationJobId: "job-review",
      orchestration: { operatorDelegate: CHEF, classRungs: { docs: { rung: "b" } } },
    });
    const enqueueRun = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const service = createWorkboardAutomationNudgeService({ store });
    // As the plugin wires it.
    store.onVerdict = async (card, verdictBy) => await service.nudge({ cards: [card], verdictBy });
    // Each step starts the service afresh, which ends the previous step's cooldown.
    const restart = async () => {
      service.stop();
      await service.start(nudgeContext(enqueueRun));
    };
    const verdict = async (agentId: string, cardId: string) =>
      await comment(store, agentId, cardId, "Verdict: accept");
    try {
      const atA = await importNodeRound(store);
      await restart();
      await verdict("dev", atA.id);
      expect(enqueueRun.mock.calls).toEqual([["job-chef", "if-enabled"]]);

      // The delegate's own verdict does not run its job again.
      await restart();
      await verdict("chef", atA.id);
      const atB = await importNodeRound(store, ["class:docs"]);
      await verdict("dev", atB.id);
      expect(enqueueRun).toHaveBeenCalledOnce();
    } finally {
      service.stop();
    }
  });
});

// Workboard tests cover the operator deciding rework on an imported, unpublished node ticket.
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { finishNodeTicket, git, postVerdict, removeTempRoots } from "./node-ticket.test-support.js";
import { publishedReviewRounds } from "./review-decisions.js";

afterEach(() => {
  removeTempRoots();
});

describe("node ticket rework from review", () => {
  it("publishes an imported round moved to todo, then reworks it with the earlier feedback", async () => {
    const { store, card, repos, handoffs, warn, github, gateway } = await finishNodeTicket({});
    await handoffs.resume(warn);
    await postVerdict(store, card.id, "Verdict: rework: the flag name is wrong");
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    await store.addComment(card.id, { body: "Rename the flag to --strict." });

    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);

    const blocked = await store.get(card.id);
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.metadata?.comments?.at(-1)?.body).toContain(
      "Fix the cause, then move the card to todo again to retry.",
    );

    github.tokens.set("acme/app", "token-app");
    github.openPulls.push("https://github.com/acme/app/pull/7");
    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    const stored = await store.get(card.id);
    expect(stored?.status).toBe("running");
    expect(stored?.metadata?.automation?.target?.worktree?.rework).toMatchObject({ round: 1 });
    expect(publishedReviewRounds(stored).at(-1)).toMatchObject({
      verdict: "rework",
    });
    const message = String(
      gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create")?.[1]?.message,
    );
    expect(message).toContain("Review rework, round 1");
    expect(message).toContain("Rename the flag to --strict.");
    expect(message.split("## Turn contract")[0]).not.toContain("Draft PR failed");
    // The PR branch still merges cleanly, so the round is not asked to merge the base.
    expect(message).not.toContain("no longer merges");
  });
  it("briefs the rework with the round's full verdict when the operator only points at it", async () => {
    const { store, card, repos, handoffs, warn, github, gateway } = await finishNodeTicket({});
    await handoffs.resume(warn);
    // Longer than the 400 chars the Recent comments list keeps, with its second ask at the end.
    const verdict = `**Verdict:** rework: the runbook skips mkdir. ${"Step 5 fails on a fresh account. ".repeat(15)}Also prove reset twice with identical seeded state.`;
    await postVerdict(store, card.id, verdict);
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    github.tokens.set("acme/app", "token-app");
    github.openPulls.push("https://github.com/acme/app/pull/7");
    await store.addComment(card.id, { body: "rework as recommended" }, undefined, "operator");

    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    const message = String(
      gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create")?.[1]?.message,
    );
    expect(message).toContain("rework as recommended");
    expect(message).toContain(`### The reviewer's verdict`);
    expect(message).toContain(verdict);
  });
  it("reworks an accepted round with the comments written between its verdict and the accept", async () => {
    const { store, card, repos, handoffs, warn, github, gateway } = await finishNodeTicket({});
    await handoffs.resume(warn);
    await postVerdict(store, card.id);
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    github.tokens.set("acme/app", "token-app");
    github.openPulls.push("https://github.com/acme/app/pull/7");
    // Longer than the 400 chars the Recent comments list keeps of each comment.
    const decisions = `Operator decisions: ${"keep the archive read-only. ".repeat(20)}Then draft the ADR.`;
    await store.addComment(card.id, { body: decisions });

    await store.move(card.id, "done", undefined);
    await handoffs.resume(warn);
    expect((await store.get(card.id))?.metadata?.automation?.target?.worktree?.handoff?.phase).toBe(
      "published",
    );
    await store.addComment(card.id, { body: "Rework as recommended." });
    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    expect((await store.get(card.id))?.status).toBe("running");
    const message = String(
      gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create")?.[1]?.message,
    );
    const feedback = message.split("## Turn contract")[0];
    expect(feedback).toContain(decisions);
    expect(feedback).toContain("Rework as recommended.");
  });

  it("briefs a rework with an operator's comment written while the round ran, in full and apart from the review", async () => {
    // Longer than the 400 chars the Recent comments list keeps of each comment.
    const instruction = `Use the v2 export API. ${"The v1 endpoint is going away. ".repeat(15)}Keep the CSV header.`;
    const { store, card, repos, handoffs, warn, github, gateway } = await finishNodeTicket({
      duringRound: async (running, cardId) => {
        await running.addComment(cardId, { body: instruction }, undefined, "operator");
      },
    });
    await handoffs.resume(warn);
    await postVerdict(store, card.id, "Verdict: rework: the export still calls v1");
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    github.tokens.set("acme/app", "token-app");
    github.openPulls.push("https://github.com/acme/app/pull/7");
    await store.addComment(card.id, { body: "rework as recommended" }, undefined, "operator");

    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    expect((await store.get(card.id))?.status).toBe("running");
    const message = String(
      gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create")?.[1]?.message,
    );
    expect(message.split("### Operator comments from your previous round")[1]).toContain(
      instruction,
    );
    expect(message.split("### Review feedback")[1]?.split("###")[0]).not.toContain(instruction);
  });
  it("refuses an operator's Start while a round moved to todo waits for its draft PR, then reworks it", async () => {
    const { store, card, repos, handoffs, warn, github, gateway } = await finishNodeTicket({});
    await handoffs.resume(warn);
    await postVerdict(store, card.id, "Verdict: rework: the flag name is wrong");
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    github.tokens.set("acme/app", "token-app");
    github.openPulls.push("https://github.com/acme/app/pull/7");
    await store.addComment(card.id, { body: "Rename the flag to --strict." });

    const moved = await store.move(card.id, "todo", undefined);
    // The Control UI offers Start on the moved card before the handoff pass publishes.
    const { started, startFailures } = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run: vi.fn() },
      nodeTickets: gateway,
      options: { cardId: card.id, maxStarts: 1, queue: "request", now: moved.updatedAt },
    });
    expect(started).toEqual([]);
    expect(startFailures[0]?.error).toContain("starts by itself");
    expect((await store.get(card.id))?.status).toBe("todo");

    await handoffs.resume(warn);
    await handoffs.resume(warn);

    expect(warn).not.toHaveBeenCalled();
    const stored = await store.get(card.id);
    expect(stored?.status).toBe("running");
    expect(stored?.metadata?.automation?.target?.worktree?.rework).toMatchObject({ round: 1 });
  });

  it("refuses to turn an Unblock after a failed accept into rework", async () => {
    const { store, card, repos, handoffs, warn } = await finishNodeTicket({});
    await handoffs.resume(warn);
    await postVerdict(store, card.id);
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    await store.move(card.id, "done", undefined);
    await handoffs.resume(warn);
    expect((await store.get(card.id))?.status).toBe("blocked");

    await expect(store.unblock(card.id)).rejects.toThrow("This round was accepted");
    expect((await store.get(card.id))?.status).toBe("blocked");
  });

  it("sends a move to todo without feedback after the verdict back to backlog", async () => {
    const { store, card, repos, handoffs, warn, github } = await finishNodeTicket({});
    await handoffs.resume(warn);
    await store.addComment(card.id, { body: "Early note before the review." });
    await postVerdict(store, card.id, "Verdict: rework: the flag name is wrong");
    git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    github.tokens.set("acme/app", "token-app");
    github.openPulls.push("https://github.com/acme/app/pull/7");

    await store.move(card.id, "todo", undefined);
    await handoffs.resume(warn);
    await handoffs.resume(warn);

    const stored = await store.get(card.id);
    expect(stored?.status).toBe("backlog");
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain("Reopened without a review comment");
  });

  it.each([
    { accounts: "free", freeIn: 0 },
    { accounts: "usage-limited", freeIn: 3_600_000 },
  ])(
    "sends a move to ready without feedback back to backlog when a scheduled pass runs first and the agent's accounts are $accounts",
    async ({ freeIn }) => {
      const { store, card, repos, handoffs, warn, github, gateway } = await finishNodeTicket({});
      await handoffs.resume(warn);
      await postVerdict(store, card.id, "Verdict: rework: the flag name is wrong");
      git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
      github.tokens.set("acme/app", "token-app");
      github.openPulls.push("https://github.com/acme/app/pull/7");

      await store.move(card.id, "ready", undefined);
      await dispatchAndStartWorkboardCards({
        store,
        subagent: { run: vi.fn() },
        nodeTickets: gateway,
        modelAccounts: { accountFreeAt: async (_config, _agentId, now) => ({ at: now + freeIn }) },
      });
      await handoffs.resume(warn);
      await handoffs.resume(warn);

      const stored = await store.get(card.id);
      expect(stored?.status).toBe("backlog");
      expect(stored?.startRequest).toBeUndefined();
      expect(stored?.metadata?.comments?.at(-1)?.body).toContain(
        "Reopened without a review comment",
      );
    },
  );
});

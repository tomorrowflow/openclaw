// Workboard tests cover syncing a published node ticket PR's GitHub state onto its card.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkboardAutomationNudgeService } from "./automation-nudge.js";
import { workboardCardStage } from "./card-stage.js";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { nudgeContext, runSessionSweep } from "./lifecycle-sync.test-support.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import { PULL_REQUEST_SYNC_INTERVAL_MS } from "./node-ticket-pr-state.js";
import { nodeTicketTarget } from "./node-ticket.js";
import {
  createNodeCard,
  doneReport,
  endedSession,
  finishNodeTicket,
  git,
  postVerdict,
  removeTempRoots,
  reviewedDoneReport,
} from "./node-ticket.test-support.js";
import { publishedReviewRounds } from "./review-decisions.js";
import { createWorkboardTools } from "./tools.js";
import { projectWorkboardTrust } from "./trust-kpis.js";

afterEach(() => {
  removeTempRoots();
  vi.restoreAllMocks();
});

const PR = "https://github.com/acme/app/pull/7";

/**
 * A clock the test moves. With `dateNow`, Date.now reads it too, one
 * millisecond per read, so card comments and the handoff pass share one clock.
 */
function testClock(dateNow: boolean) {
  let clock = Date.now();
  if (dateNow) {
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
  }
  return {
    now: dateNow ? () => Date.now() : () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

/** One handoff pass whose round start fails before it claims the card. */
async function failedStartPass(
  ticket: Awaited<ReturnType<typeof finishNodeTicket>>,
  now: () => number,
) {
  await createNodeTicketHandoffs({
    store: ticket.store,
    runtime: ticket.gateway,
    config: () => ({}),
    github: ticket.github.access,
    start: async () => ({ startFailures: [{ error: "node offline" }] }),
    now,
  }).resume(ticket.warn);
}

/** How often the handoff passes read the PR itself, not the PR list. */
function pullReads(ticket: Awaited<ReturnType<typeof finishNodeTicket>>) {
  return ticket.github.requests.filter(
    (request) => request.method === "GET" && request.url.endsWith("/pulls/7"),
  ).length;
}

/** The card comments saying the PR could not be marked as not accepted. */
async function unmarkedComments(ticket: Awaited<ReturnType<typeof finishNodeTicket>>) {
  const card = await ticket.store.get(ticket.card.id);
  return (card?.metadata?.comments ?? []).filter((comment) =>
    comment.body.includes("could not be marked as not accepted"),
  ).length;
}

/** Publishes a node ticket's draft PR through the handoff pass on a clock the test moves. */
async function publishedTicket(
  params: Parameters<typeof finishNodeTicket>[0] & { dateNow?: boolean } = {},
) {
  const clock = testClock(params.dateNow ?? false);
  const ticket = await finishNodeTicket({ ...params, now: clock.now });
  await ticket.handoffs.resume(ticket.warn);
  await postVerdict(ticket.store, ticket.card.id);
  git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  ticket.github.tokens.set("acme/app", "token-app");
  await ticket.store.move(ticket.card.id, "done", undefined);
  await ticket.handoffs.resume(ticket.warn);
  const pullRequest = async () =>
    (await ticket.store.get(ticket.card.id))?.metadata?.automation?.target?.worktree?.handoff;
  const listCalls = () =>
    ticket.github.requests.filter((request) =>
      String((request.body as { query?: unknown } | undefined)?.query).includes("pullRequests("),
    );
  /** One handoff pass after the sync interval elapsed. */
  const syncPass = async () => {
    clock.advance(PULL_REQUEST_SYNC_INTERVAL_MS);
    await ticket.handoffs.resume(ticket.warn);
  };

  /** The message the newest session started with. */
  const brief = () =>
    String(
      ticket.gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create")?.[1]
        ?.message,
    );
  return {
    ...ticket,
    pullRequest,
    listCalls,
    syncPass,
    failedStartPass: async () => await failedStartPass(ticket, clock.now),
    brief,
    ...clock,
  };
}

/**
 * The PR state sync reopens the done ticket for its base conflict, then GitHub
 * reports the PR mergeable again at the accepted head, or at a new head
 * someone pushed, before the round starts.
 */
async function conflictClearedBeforeStart(params: { pushed: boolean }) {
  const ticket = await publishedTicket();
  ticket.github.openPulls.push(PR);
  ticket.github.conflictingPulls.add(PR);
  await ticket.syncPass();
  expect((await ticket.store.get(ticket.card.id))?.status).toBe("todo");
  const handoff = await ticket.pullRequest();
  const accepted = handoff?.phase === "published" ? handoff.headCommit : "";
  let head = accepted;
  if (params.pushed) {
    head = git(ticket.repos.origin, "commit-tree", `${accepted}^{tree}`, "-p", accepted, "-m", "x");
    git(ticket.repos.origin, "update-ref", `refs/heads/factory/${ticket.card.id}`, head);
  }
  ticket.github.conflictingPulls.delete(PR);
  ticket.github.queue.pullHeads.set(PR, head);
  const sessions = ticket.gateway.respond.mock.calls.length;
  await ticket.handoffs.resume(ticket.warn);
  return { ticket, accepted, head, sessions, stored: await ticket.store.get(ticket.card.id) };
}

/**
 * An accepted publish reopened for its base conflict, by the PR state sync or
 * by an operator's move to todo without a comment, whose round start failed
 * after it marked the PR. The conflict clears at the accepted head before the
 * operator unblocks it.
 */
async function clearedAcceptedConflictRound(params: {
  operator: boolean;
  title?: string;
  /** Posted as an operator comment while the final pass unmarks the PR on GitHub. */
  midPassComment?: string;
}) {
  const ticket = await publishedTicket({ dateNow: true });
  if (params.title) {
    await ticket.store.update(ticket.card.id, { title: params.title });
  }
  ticket.github.openPulls.push(PR);
  ticket.github.conflictingPulls.add(PR);
  if (params.operator) {
    await ticket.store.move(ticket.card.id, "todo", undefined);
  } else {
    await ticket.syncPass();
  }
  await ticket.failedStartPass();
  expect((await ticket.store.get(ticket.card.id))?.status).toBe("blocked");
  expect(ticket.github.pullTexts.get(PR)?.title).toMatch(/^\[not accepted, rework round 1\] /);
  const handoff = await ticket.pullRequest();
  ticket.github.conflictingPulls.delete(PR);
  ticket.github.queue.pullHeads.set(PR, handoff?.phase === "published" ? handoff.headCommit : "");
  await ticket.store.unblock(ticket.card.id);
  const midPassComment = params.midPassComment;
  if (midPassComment) {
    const fetch = vi.mocked(ticket.github.access.fetch);
    const github = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, init) => {
      if (init?.method === "PATCH") {
        await ticket.store.addComment(
          ticket.card.id,
          { body: midPassComment },
          undefined,
          "operator",
        );
      }
      return await github!(url, init);
    });
  }
  await ticket.handoffs.resume(ticket.warn);
  return ticket;
}

describe("node ticket PR state sync", () => {
  it("records the publish's draft, then a merge with one list call, and stops reading a merged PR", async () => {
    const ticket = await publishedTicket();
    expect(await ticket.pullRequest()).toMatchObject({
      phase: "published",
      pullRequestUrl: PR,
      pullRequest: { state: "draft", checkedAt: ticket.now() },
    });
    // Passes inside the interval read nothing from GitHub.
    await ticket.handoffs.resume(ticket.warn);
    expect(ticket.listCalls()).toEqual([]);

    ticket.github.openPulls.push(PR);
    ticket.github.draftPulls.add(PR);
    const before = await ticket.store.get(ticket.card.id);
    await ticket.syncPass();
    expect(ticket.listCalls()).toHaveLength(1);
    expect(ticket.listCalls()[0]).toMatchObject({ method: "POST", auth: "Bearer token-app" });
    // An unchanged state writes nothing.
    expect((await ticket.store.get(ticket.card.id))?.updatedAt).toBe(before?.updatedAt);

    ticket.github.openPulls.splice(0);
    ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: true });
    await ticket.syncPass();
    const merged = await ticket.store.get(ticket.card.id);
    expect(ticket.warn).not.toHaveBeenCalled();
    expect(merged?.metadata?.automation?.target?.worktree?.handoff).toMatchObject({
      pullRequest: { state: "merged", checkedAt: ticket.now() },
    });
    expect(merged && workboardCardStage(merged)).toMatchObject({
      kind: "published",
      pullRequestUrl: PR,
      pullRequestState: "merged",
    });
    // The merge is a GitHub fact; the round's accept verdict stays as recorded.
    expect(publishedReviewRounds(merged).at(-1)).toMatchObject({
      verdict: "accept",
    });

    await ticket.syncPass();
    expect(ticket.listCalls()).toHaveLength(2);
  });

  it.each([
    [
      "runs the board's operator delegate job once",
      { agentId: "chef", automationJobId: "job-chef" },
    ],
    ["runs nothing on a board without an operator delegate", undefined],
  ])("%s when the sync sees the PR merged", async (_name, operatorDelegate) => {
    const ticket = await publishedTicket();
    await ticket.store.upsertBoard({
      id: "default",
      automationJobId: "job-review",
      ...(operatorDelegate ? { orchestration: { operatorDelegate } } : {}),
    });
    const enqueueRun = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const service = createWorkboardAutomationNudgeService({ store: ticket.store });
    // As the plugin wires it.
    ticket.store.onMerged = async (card) => await service.nudge({ cards: [card], merged: true });
    // Each step starts the service afresh, which ends the previous step's cooldown.
    const restart = async () => {
      service.stop();
      await service.start(nudgeContext(enqueueRun));
    };
    try {
      await restart();
      ticket.github.openPulls.push(PR);
      await ticket.syncPass();
      expect(enqueueRun).not.toHaveBeenCalled();

      ticket.github.openPulls.splice(0);
      ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: true });
      await ticket.syncPass();
      await restart();
      await ticket.syncPass();
      expect(enqueueRun.mock.calls).toEqual(operatorDelegate ? [["job-chef", "if-enabled"]] : []);
    } finally {
      service.stop();
    }
  });

  it("records a merge on the first pass after a Gateway restart", async () => {
    const ticket = await publishedTicket();
    ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: true });

    await createNodeTicketHandoffs({
      store: ticket.store,
      runtime: ticket.gateway,
      config: () => ({}),
      github: ticket.github.access,
      start: async () => ({ startFailures: [] }),
      now: ticket.now,
    }).resume(ticket.warn);

    expect(ticket.listCalls()).toHaveLength(1);
    expect(await ticket.pullRequest()).toMatchObject({
      pullRequest: { state: "merged", checkedAt: ticket.now() },
    });
  });

  it("records a PR closed without merging and a draft marked ready", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    await ticket.syncPass();
    expect(await ticket.pullRequest()).toMatchObject({ pullRequest: { state: "open" } });

    ticket.github.openPulls.splice(0);
    ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: false });
    await ticket.syncPass();
    expect(await ticket.pullRequest()).toMatchObject({ pullRequest: { state: "closed" } });
  });

  it("reopens a done ticket once when its PR conflicts with the base", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.draftPulls.add(PR);
    ticket.github.conflictingPulls.add(PR);
    await ticket.syncPass();
    const reopened = await ticket.store.get(ticket.card.id);
    expect(reopened?.status).toBe("todo");
    expect(reopened?.metadata?.comments?.at(-1)?.body).toContain(
      `The draft PR ${PR} no longer merges into its base branch.`,
    );
    expect(await ticket.pullRequest()).toMatchObject({ conflictReworkAt: ticket.now() });

    // An operator who sends it back to done owns the conflict; the sync does not loop.
    await ticket.store.move(ticket.card.id, "done", undefined);
    await ticket.syncPass();
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("done");
  });

  it("fetches the base to name conflicting files only for a ticket the sync reopens", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    await ticket.store.move(ticket.card.id, "backlog", undefined);
    const remote = vi.spyOn(ticket.github.access, "remoteUrl");

    await ticket.syncPass();
    await ticket.syncPass();

    expect((await ticket.store.get(ticket.card.id))?.status).toBe("backlog");
    expect(remote).not.toHaveBeenCalled();
  });

  it("briefs an operator-reopened rework to merge the base its PR branch conflicts with", async () => {
    const ticket = await publishedTicket();
    // A sibling PR changed the same file on main after the publish.
    writeFileSync(path.join(ticket.repos.origin, "parser.py"), "sibling\n");
    git(ticket.repos.origin, "add", "-A");
    git(ticket.repos.origin, "commit", "-q", "-m", "sibling");

    // The operator reopens it before the PR state sync noticed the conflict,
    // with feedback that does not mention the merge.
    await ticket.store.addComment(ticket.card.id, { body: "Tighten the timeout test." });
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);

    const started = await ticket.store.get(ticket.card.id);
    expect(started?.status).toBe("running");
    expect(started?.metadata?.automation?.target?.worktree?.rework).toMatchObject({
      round: 1,
      baseConflict: true,
    });
    const message = String(
      ticket.gateway.respond.mock.calls.findLast(([method]) => method === "sessions.create")?.[1]
        ?.message,
    );
    expect(message).toContain(`${PR} no longer merges into its base branch origin/HEAD`);
  });

  it("flags a round that left its conflicting head unchanged and refuses an agent's accept of it", async () => {
    const ticket = await publishedTicket({ docsRung: "b", dateNow: true });
    writeFileSync(path.join(ticket.repos.origin, "parser.py"), "sibling\n");
    git(ticket.repos.origin, "add", "-A");
    git(ticket.repos.origin, "commit", "-q", "-m", "sibling");
    await ticket.store.addComment(ticket.card.id, { body: "Tighten the timeout test." });
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);
    const reopened = await ticket.store.get(ticket.card.id);
    const head = reopened?.metadata?.automation?.target?.worktree?.rework?.startCommit ?? "";
    expect(reopened?.metadata?.automation?.target?.worktree?.rework?.baseConflict).toBe(true);
    // The round reports done without a commit, as GLB-1.32's "No new commits" round did.
    await syncWorkboardAgentEnded({
      store: ticket.store,
      event: { runId: reopened?.runId, success: true, messages: reviewedDoneReport },
      context: { runId: reopened?.runId, sessionKey: reopened?.sessionKey },
      readSessions: endedSession(),
    });
    await ticket.handoffs.resume(ticket.warn);

    const imported = await ticket.store.get(ticket.card.id);
    expect(imported?.status).toBe("review");
    expect(imported?.metadata?.comments?.at(-1)?.body).toContain(
      `no commit to ${head.slice(0, 12)}, the PR head it started from, which conflicts with its base branch`,
    );
    await postVerdict(ticket.store, ticket.card.id);
    const move = expectDefined(
      createWorkboardTools({ store: ticket.store, context: { agentId: "dev" } }).find(
        (tool) => tool.name === "workboard_move",
      ),
      "workboard_move",
    );
    await expect(move.execute("accept", { id: ticket.card.id, status: "done" })).rejects.toThrow(
      "conflicts with its base branch",
    );
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
  });

  it("keeps a conflict round that re-ran the proof out of the rework count", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    // Moving the fixture's run to done released its claim, as a live conflict
    // arrives long after the run lapsed.
    expect((await ticket.store.get(ticket.card.id))?.metadata?.claim).toBeUndefined();
    await ticket.syncPass();
    // The next handoff pass starts the reopened round, as the conflict comment is its feedback.
    await ticket.handoffs.resume(ticket.warn);
    const reopened = await ticket.store.get(ticket.card.id);
    expect(reopened?.status).toBe("running");
    expect(ticket.brief()).toContain(`The draft PR ${PR} no longer merges into its base branch.`);
    const runId = reopened?.runId;
    const sessionKey = reopened?.sessionKey;
    const reworkTree = reopened?.metadata?.automation?.target?.worktree?.path;
    // The round commits fresh proof besides the merge, as an ios-ui round does.
    git(reworkTree!, "commit", "-q", "--allow-empty", "-m", "proof screenshots");
    await syncWorkboardAgentEnded({
      store: ticket.store,
      event: { runId, success: true, messages: doneReport },
      context: { runId, sessionKey },
      readSessions: endedSession(),
    });
    await ticket.handoffs.resume(ticket.warn);

    const stored = await ticket.store.get(ticket.card.id);
    expect(stored?.metadata?.automation?.target?.worktree?.rework).toMatchObject({
      round: 1,
      unchangedRounds: [1],
    });
    expect(projectWorkboardTrust([stored!], "default", ticket.now()).total).toMatchObject({
      reworkRounds: 0,
      cleanAccepted: 1,
    });
  });

  it("starts the merge round when an operator reopens a conflicting PR without a comment", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    // The operator sees the conflict on GitHub before the PR state sync does (GLB-1.32).
    ticket.advance(60_000);
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);

    const started = await ticket.store.get(ticket.card.id);
    expect(started?.status).toBe("running");
    expect(started?.metadata?.automation?.target?.worktree?.rework).toMatchObject({
      round: 1,
      unchangedRounds: [1],
    });
    expect(ticket.brief()).toContain(
      `The draft PR ${PR} no longer merges into its base branch. Merge the base branch`,
    );
  });

  it("skips a conflict round whose conflict cleared while the PR head stayed the accepted one", async () => {
    const { ticket, accepted, sessions, stored } = await conflictClearedBeforeStart({
      pushed: false,
    });

    expect(stored?.status).toBe("done");
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain(
      `${PR} merges into its base branch again at the accepted head ${accepted.slice(0, 12)}`,
    );
    expect(ticket.gateway.respond.mock.calls.slice(sessions)).toEqual([]);
    // The PR is not retitled as not accepted.
    expect(ticket.github.pullTexts.get(PR)).toBeUndefined();
  });

  it("asks a conflict round for fresh proof when the PR head changed and the conflict cleared", async () => {
    const { ticket, accepted, head, stored } = await conflictClearedBeforeStart({ pushed: true });

    expect(stored?.status).toBe("running");
    expect(stored?.metadata?.automation?.target?.worktree?.rework?.startCommit).toBe(head);
    expect(ticket.brief()).toContain(
      `moved from the accepted ${accepted.slice(0, 12)} to ${head.slice(0, 12)}, which merges into its base branch. Do not merge the base branch; re-run the ticket's proof on ${head.slice(0, 12)}`,
    );
  });

  it("rechecks a queued conflict round once its slot frees, without reading the PR while it waits", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    await ticket.syncPass();
    ticket.store.nodeTicketConcurrency = 0;
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.startRequest).toBeDefined();
    const handoff = await ticket.pullRequest();
    const accepted = handoff?.phase === "published" ? handoff.headCommit : "";
    ticket.github.conflictingPulls.delete(PR);
    ticket.github.queue.pullHeads.set(PR, accepted);
    const reads = pullReads(ticket);

    await ticket.handoffs.resume(ticket.warn);
    expect(pullReads(ticket)).toBe(reads);

    ticket.store.nodeTicketConcurrency = 1;
    const sessions = ticket.gateway.respond.mock.calls.length;
    await ticket.handoffs.resume(ticket.warn);
    const stored = await ticket.store.get(ticket.card.id);
    expect(stored?.status).toBe("done");
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain(
      `${PR} merges into its base branch again at the accepted head ${accepted.slice(0, 12)}`,
    );
    expect(ticket.gateway.respond.mock.calls.slice(sessions)).toEqual([]);
  });

  it("starts a queued conflict round once the parent it waited on is done", async () => {
    const ticket = await publishedTicket();
    const parent = await ticket.store.create({ title: "Parent", boardId: "app", status: "done" });
    await ticket.store.linkCards(parent.id, ticket.card.id);
    await ticket.store.move(parent.id, "todo", undefined);
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    await ticket.syncPass();
    await ticket.handoffs.resume(ticket.warn);
    const queued = await ticket.store.get(ticket.card.id);
    expect(queued?.status).toBe("todo");
    expect(queued?.startRequest).toMatchObject({ source: "reopen" });

    await ticket.store.move(parent.id, "done", undefined);
    await ticket.handoffs.resume(ticket.warn);
    await ticket.handoffs.resume(ticket.warn);

    const started = await ticket.store.get(ticket.card.id);
    expect(started?.status).toBe("running");
    expect(started?.startRequest).toBeUndefined();
  });

  it("does not reread a queued conflict round's PR while another ticket's usage limit holds its node", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    ticket.github.failPullEdits.value = true;
    await ticket.syncPass();
    const other = await createNodeCard(ticket.store, ticket.repos.target);
    const { started } = await dispatchAndStartWorkboardCards({
      store: ticket.store,
      subagent: { run: vi.fn() },
      nodeTickets: ticket.gateway,
      options: { cardId: other.id, maxStarts: 1 },
    });
    const run = expectDefined(started[0], "other ticket's run");
    const limit = "You've hit your session limit · resets 11:10pm (Europe/Berlin)";
    await syncWorkboardAgentEnded({
      store: ticket.store,
      event: { runId: run.runId, success: false, error: limit, messages: [] },
      context: { runId: run.runId, sessionKey: run.sessionKey },
      readSessions: async () => ({
        sessions: [{ key: run.sessionKey, status: "running" as const, hasActiveRun: true }],
        complete: true,
      }),
    });
    await runSessionSweep({
      store: ticket.store,
      sessions: [
        { key: run.sessionKey, status: "failed", hasActiveRun: false, updatedAt: Date.now() + 1 },
      ],
    });
    expect((await ticket.store.get(other.id))?.startRequest?.usageLimitResetsAt).toBeGreaterThan(
      Date.now(),
    );
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.startRequest).toBeDefined();
    const reads = pullReads(ticket);

    for (let pass = 0; pass < 5; pass += 1) {
      await ticket.handoffs.resume(ticket.warn);
    }

    expect(pullReads(ticket)).toBe(reads);
    expect(await unmarkedComments(ticket)).toBe(1);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("todo");
  });

  it("posts a queued conflict round's PR marking failure once while its start keeps waiting", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    ticket.github.conflictingPulls.add(PR);
    ticket.github.failPullEdits.value = true;
    await ticket.syncPass();
    ticket.store.nodeTicketConcurrency = 0;
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.startRequest).toBeDefined();
    expect(await unmarkedComments(ticket)).toBe(1);
    ticket.store.nodeTicketConcurrency = 1;
    // A start that loses its claim to a concurrent card change leaves the card queued.
    const handoffs = createNodeTicketHandoffs({
      store: ticket.store,
      runtime: ticket.gateway,
      config: () => ({}),
      github: ticket.github.access,
      start: async (_cardId, queue) =>
        queue === "drain"
          ? { startFailures: [{ error: "Card changed.", changed: true as const }] }
          : { startFailures: [] },
    });

    for (let pass = 0; pass < 5; pass += 1) {
      await handoffs.resume(ticket.warn);
    }

    expect(await unmarkedComments(ticket)).toBe(1);
    expect((await ticket.store.get(ticket.card.id))?.startRequest).toBeDefined();
  });

  it.each([
    { reopenedBy: "the PR state sync", operator: false },
    { reopenedBy: "an operator", operator: true },
  ])(
    "returns an accepted publish to done and unmarks its PR when the conflict $reopenedBy reopened it for clears",
    async ({ operator }) => {
      const ticket = await clearedAcceptedConflictRound({ operator });

      const stored = await ticket.store.get(ticket.card.id);
      expect(stored?.status).toBe("done");
      expect(stored?.metadata?.comments?.at(-1)?.body).toContain(
        "merges into its base branch again at the accepted head",
      );
      expect(ticket.github.pullTexts.get(PR)?.title).not.toContain("not accepted");
      expect(ticket.github.pullTexts.get(PR)?.body).not.toContain("Not accepted");
    },
  );

  it("returns a keyed accepted publish to done when its conflict clears after the ticket-ID ask", async () => {
    const ticket = await clearedAcceptedConflictRound({
      operator: false,
      title: "[APP-1.02] Fix the parser",
    });

    const stored = await ticket.store.get(ticket.card.id);
    expect(stored?.metadata?.comments?.map((comment) => comment.body)).toContainEqual(
      expect.stringContaining("names the ticket ID APP-1.02"),
    );
    expect(stored?.status).toBe("done");
    expect(ticket.github.pullTexts.get(PR)?.title).not.toContain("not accepted");
  });

  it("keeps an operator comment posted while a cleared conflict round ends as review", async () => {
    const ticket = await clearedAcceptedConflictRound({
      operator: false,
      midPassComment: "Also rename the flag.",
    });

    expect((await ticket.store.get(ticket.card.id))?.status).toBe("todo");
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("running");
    expect(ticket.brief()).toContain("Also rename the flag.");
  });

  it("reopens a publish returned to done for its next conflict", async () => {
    const ticket = await clearedAcceptedConflictRound({ operator: false });
    ticket.github.conflictingPulls.add(PR);
    await ticket.syncPass();

    const reopened = await ticket.store.get(ticket.card.id);
    expect(reopened?.status).toBe("todo");
    expect(reopened?.metadata?.comments?.at(-1)?.body).toContain(
      `The draft PR ${PR} no longer merges into its base branch.`,
    );
  });

  it("sends an operator's no-comment reopen of a publish returned to done to backlog", async () => {
    const ticket = await clearedAcceptedConflictRound({ operator: false });
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);

    const stored = await ticket.store.get(ticket.card.id);
    expect(stored?.status).toBe("backlog");
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain("Reopened without a review comment");
  });

  it("sends a never-accepted publish whose conflict round cleared to backlog, not done", async () => {
    const clock = testClock(true);
    const ticket = await finishNodeTicket({ now: clock.now });
    await ticket.handoffs.resume(ticket.warn);
    await postVerdict(ticket.store, ticket.card.id, "Verdict: rework: the flag name is wrong");
    git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    ticket.github.tokens.set("acme/app", "token-app");
    ticket.github.openPulls.push(PR);
    await ticket.store.move(ticket.card.id, "todo", undefined);
    // The first pass publishes the rework decision, the next one reopens it.
    await ticket.handoffs.resume(ticket.warn);
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("backlog");

    ticket.github.conflictingPulls.add(PR);
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await failedStartPass(ticket, clock.now);
    const blocked = await ticket.store.get(ticket.card.id);
    expect(blocked?.status).toBe("blocked");
    const handoff = blocked?.metadata?.automation?.target?.worktree?.handoff;
    ticket.github.conflictingPulls.delete(PR);
    ticket.github.queue.pullHeads.set(PR, handoff?.phase === "published" ? handoff.headCommit : "");
    await ticket.store.unblock(ticket.card.id);
    await ticket.handoffs.resume(ticket.warn);

    const stored = await ticket.store.get(ticket.card.id);
    expect(stored?.status).toBe("backlog");
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain("Reopened without a review comment");
    expect(ticket.github.pullTexts.get(PR)?.title).toMatch(/^\[not accepted, rework round 1\] /);

    // The cleared conflict's comment is no review feedback for the next move.
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("backlog");
  });

  it("asks a rework round for a commit naming the ticket ID when no commit on the branch does", async () => {
    const ticket = await publishedTicket();
    ticket.github.openPulls.push(PR);
    await ticket.store.update(ticket.card.id, { title: "[APP-1.02] Fix the parser" });
    await ticket.store.addComment(ticket.card.id, { body: "Tighten the timeout test." });
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);

    expect((await ticket.store.get(ticket.card.id))?.status).toBe("running");
    expect(ticket.brief()).toContain("Name the ticket ID APP-1.02 in your commit messages");
    expect(ticket.brief()).toContain(
      `No commit on factory/${ticket.card.id} names the ticket ID APP-1.02. Add a new commit whose message names it`,
    );
  });

  it("takes a commit naming the ticket ID in lowercase as naming it", async () => {
    const ticket = await publishedTicket({
      beforeCommit: (worktree) =>
        git(worktree, "commit", "-q", "--allow-empty", "-m", "app-1.02: name the ticket"),
    });
    ticket.github.openPulls.push(PR);
    await ticket.store.update(ticket.card.id, { title: "[APP-1.02] Fix the parser" });
    await ticket.store.addComment(ticket.card.id, { body: "Tighten the timeout test." });
    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);

    expect((await ticket.store.get(ticket.card.id))?.status).toBe("running");
    expect(ticket.brief()).not.toContain("No commit on");
  });

  it("pages back through the repository's PRs to find an old one", async () => {
    const ticket = await publishedTicket();
    ticket.github.closedPulls.push(
      ...Array.from({ length: 150 }, (_, index) => ({
        html_url: `https://github.com/acme/app/pull/${1000 + index}`,
        sha: "0".repeat(40),
        merged: true,
      })),
      { html_url: PR, sha: "0".repeat(40), merged: true },
    );
    await ticket.syncPass();
    expect(
      ticket
        .listCalls()
        .map((request) => (request.body as { variables: { after: unknown } }).variables.after),
    ).toEqual([null, "100"]);
    expect(await ticket.pullRequest()).toMatchObject({ pullRequest: { state: "merged" } });
  });

  it("keeps the last known state and warns when GitHub refuses or the token is gone", async () => {
    const ticket = await publishedTicket();
    ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: true });
    ticket.github.failPullList.value = true;
    await ticket.syncPass();
    expect(ticket.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("workboard PR state sync failed for acme/app: GitHub GraphQL"),
    );
    expect(ticket.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("API rate limit exceeded"),
    );
    expect(await ticket.pullRequest()).toMatchObject({ pullRequest: { state: "draft" } });

    ticket.github.failPullList.value = false;
    ticket.github.tokens.clear();
    await ticket.syncPass();
    expect(ticket.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("no GitHub token for acme/app"),
    );
    expect(await ticket.pullRequest()).toMatchObject({ pullRequest: { state: "draft" } });

    // The next pass after the cause is fixed catches up.
    ticket.github.tokens.set("acme/app", "token-app");
    await ticket.syncPass();
    expect(await ticket.pullRequest()).toMatchObject({ pullRequest: { state: "merged" } });
  });

  it("starts a ticket touching an open ticket's paths only once that PR merged, one sibling per pass", async () => {
    const ticket = await publishedTicket();
    await ticket.store.update(ticket.card.id, { touches: ["App/Theme.swift"] });
    const sibling = (title: string, touches: string[]) =>
      ticket.store.create({
        title,
        status: "ready",
        agentId: "dev",
        touches,
        workspaceAccess: { unrestricted: true },
        metadata: { automation: { target: ticket.repos.target } },
      });
    // The directory covers the published ticket's file; the two new siblings share a file too.
    const first = await sibling("Tokenize spacing", ["App", "App/Tokens.swift"]);
    const second = await sibling("Tokenize radius", ["App/Tokens.swift"]);
    const dispatch = async () =>
      await dispatchAndStartWorkboardCards({
        store: ticket.store,
        subagent: { run: vi.fn() },
        nodeTickets: ticket.gateway,
        options: { maxStarts: 2, now: ticket.now() },
      });

    // The published ticket's PR is still a draft: "first" queues on it and
    // "second" starts. Had "second" waited too, the pass could start neither.
    expect((await dispatch()).started.map(({ cardId }) => cardId)).toEqual([second.id]);
    const queued = await ticket.store.get(first.id);
    expect(queued && workboardCardStage(queued)).toMatchObject({ kind: "queued" });
    expect(queued?.metadata?.comments?.at(-1)?.body).toContain(
      `waits for open tickets touching the same paths: ${ticket.card.title} (App)`,
    );
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(first.id))?.status).toBe("ready");

    ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: true });
    await ticket.syncPass();
    await ticket.handoffs.resume(ticket.warn);
    // "second" is open on App/Tokens.swift now, so "first" keeps waiting.
    expect((await dispatch()).started).toEqual([]);
    expect((await ticket.store.get(first.id))?.status).toBe("ready");
  });

  it("starts a child ticket only once its parent's PR merged", async () => {
    const ticket = await publishedTicket();
    const child = await ticket.store.create({
      title: "Use the parser",
      status: "ready",
      agentId: "dev",
      parents: [ticket.card.id],
      workspaceAccess: { unrestricted: true },
      metadata: { automation: { target: ticket.repos.target } },
    });
    const dispatch = async () =>
      await dispatchAndStartWorkboardCards({
        store: ticket.store,
        subagent: { run: vi.fn() },
        nodeTickets: ticket.gateway,
        options: { maxStarts: 1, now: ticket.now() },
      });

    // The parent is done, but its draft PR is not on the default branch the
    // child's worktree starts from: the scheduled pass queues the child.
    expect((await dispatch()).started).toEqual([]);
    const queued = await ticket.store.get(child.id);
    expect(queued?.status).toBe("ready");
    expect(queued && workboardCardStage(queued)).toMatchObject({ kind: "queued" });
    expect(queued?.metadata?.comments?.at(-1)?.body).toContain(
      `waits for its parents' PRs to merge: ${PR}.`,
    );
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(child.id))?.status).toBe("ready");

    ticket.github.closedPulls.push({ html_url: PR, sha: "0".repeat(40), merged: true });
    await ticket.syncPass();
    await ticket.handoffs.resume(ticket.warn);
    expect(ticket.warn).not.toHaveBeenCalled();
    const started = await ticket.store.get(child.id);
    expect(started?.status).toBe("running");
    expect(started?.startRequest).toBeUndefined();
  });
});

describe("node ticket base merge check at the accept", () => {
  function commitOnOrigin(origin: string, file: string, body: string) {
    writeFileSync(path.join(origin, file), body);
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", `main changes ${file}`);
  }

  /**
   * A docs-rung-b round that pulled an older main and was imported in review;
   * main then moves on with `mainChange` before the verdict agent's accept.
   */
  async function mainMovesAfterImport(mainChange: string) {
    const ticket = await finishNodeTicket({
      docsRung: "b",
      beforeCommit: (worktree, repos) => {
        commitOnOrigin(repos.origin, "notes.md", "older main\n");
        git(worktree, "pull", "-q", "--no-rebase", "origin", "main");
      },
    });
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
    commitOnOrigin(ticket.repos.origin, mainChange, "sibling\n");
    await postVerdict(ticket.store, ticket.card.id);
    const move = expectDefined(
      createWorkboardTools({ store: ticket.store, context: { agentId: "dev" } }).find(
        (tool) => tool.name === "workboard_move",
      ),
      "workboard_move",
    );
    return {
      ...ticket,
      agentAccept: () => move.execute("accept", { id: ticket.card.id, status: "done" }),
      status: async () => (await ticket.store.get(ticket.card.id))?.status,
      lastComment: async () =>
        (await ticket.store.get(ticket.card.id))?.metadata?.comments?.at(-1)?.body,
    };
  }

  it("refuses an agent's accept of a head that conflicts with the base main moved to after the import", async () => {
    const ticket = await mainMovesAfterImport("parser.py");
    const refusal = ticket.agentAccept();
    await expect(refusal).rejects.toThrow("conflicts with origin/main in parser.py");
    await expect(refusal).rejects.not.toThrow("notes.md");
    expect(await ticket.status()).toBe("review");

    await ticket.store.move(ticket.card.id, "done", undefined);
    expect(await ticket.status()).toBe("done");
  });

  it("lets an agent accept a head that merges cleanly into the moved base", async () => {
    const ticket = await mainMovesAfterImport("other.md");
    await ticket.agentAccept();
    expect(await ticket.status()).toBe("done");
  });

  it("checks the last fetched base when the fetch fails, and says so", async () => {
    const ticket = await mainMovesAfterImport("parser.py");
    git(ticket.repos.hostRepo, "fetch", "-q", "origin");
    git(
      ticket.repos.hostRepo,
      "remote",
      "set-url",
      "origin",
      path.join(ticket.repos.origin, "gone"),
    );
    const refusal = ticket.agentAccept();
    await expect(refusal).rejects.toThrow("conflicts with origin/main in parser.py");
    await expect(refusal).rejects.toThrow("could not fetch origin/main");
    expect(await ticket.status()).toBe("review");
  });

  it("accepts against a stale base with a comment saying the fetch failed", async () => {
    const ticket = await mainMovesAfterImport("parser.py");
    git(
      ticket.repos.hostRepo,
      "remote",
      "set-url",
      "origin",
      path.join(ticket.repos.origin, "gone"),
    );
    await ticket.agentAccept();
    expect(await ticket.status()).toBe("done");
    expect(await ticket.lastComment()).toContain("could not fetch origin/main");
  });

  it("keeps other cards' writes moving while the accept fetches the base", async () => {
    const ticket = await mainMovesAfterImport("other.md");
    const other = await ticket.store.create({ title: "Elsewhere", boardId: "other" });
    git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    git(
      ticket.repos.hostRepo,
      "config",
      "core.sshCommand",
      `sh -c 'sleep 2; exec git-upload-pack "${ticket.repos.origin}"'`,
    );
    const accept = ticket.agentAccept();
    await delay(500);
    const startedAt = performance.now();
    await ticket.store.addComment(other.id, { body: "unrelated" });
    expect(performance.now() - startedAt).toBeLessThan(1000);
    await accept;
    expect(await ticket.status()).toBe("done");
  });

  it("does not take the note of a degraded check for review feedback on a reopen", async () => {
    const ticket = await mainMovesAfterImport("other.md");
    git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
    const sshCommand = git(ticket.repos.hostRepo, "config", "core.sshCommand").trim();
    git(ticket.repos.hostRepo, "config", "core.sshCommand", "false");
    await ticket.agentAccept();
    expect(await ticket.lastComment()).toContain("could not fetch origin/main");
    git(ticket.repos.hostRepo, "config", "core.sshCommand", sshCommand);
    ticket.github.tokens.set("acme/app", "token-app");
    await ticket.handoffs.resume(ticket.warn);
    expect(
      (await ticket.store.get(ticket.card.id))?.metadata?.automation?.target?.worktree?.handoff
        ?.phase,
    ).toBe("published");

    await ticket.store.move(ticket.card.id, "todo", undefined);
    await ticket.handoffs.resume(ticket.warn);
    expect(await ticket.status()).toBe("backlog");
    expect(await ticket.lastComment()).toContain("Reopened without a review comment");
  });
});

describe("node ticket flow reports the operator accepted", () => {
  const FLOW = "docs/flows/dictation.html";
  const CHEF = { agentId: "chef", automationJobId: "job-chef" };

  /**
   * Round 0 commits a flow report; the operator accepts it (and the PR then
   * conflicts) or sends it back. Round 1 commits `files` and is imported, and
   * the board delegates rung a decisions to chef.
   */
  async function nextRound(decision: "accept" | "rework", files: Record<string, string>) {
    const round0 = {
      files: { [FLOW]: "<p>flow</p>", "parser.py": "ok\n" },
      beforeCommit: (worktree: string) =>
        mkdirSync(path.join(worktree, "docs/flows"), { recursive: true }),
    };
    let ticket: Awaited<ReturnType<typeof finishNodeTicket>>;
    if (decision === "accept") {
      const published = await publishedTicket({ ...round0, dateNow: true });
      published.github.openPulls.push(PR);
      published.github.conflictingPulls.add(PR);
      await published.syncPass();
      ticket = published;
    } else {
      ticket = await finishNodeTicket(round0);
      await ticket.handoffs.resume(ticket.warn);
      await postVerdict(ticket.store, ticket.card.id);
      git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
      ticket.github.tokens.set("acme/app", "token-app");
      await ticket.store.addComment(ticket.card.id, { body: "Tighten the timeout test." });
      await ticket.store.move(ticket.card.id, "todo", undefined);
      // The first pass publishes the draft PR the rework session starts from.
      await ticket.handoffs.resume(ticket.warn);
    }
    await ticket.handoffs.resume(ticket.warn);
    const running = expectDefined(await ticket.store.get(ticket.card.id), "running card");
    expect(running.status).toBe("running");
    const worktree = expectDefined(nodeTicketTarget(running)?.worktree, "worktree");
    expect(worktree.rework?.round).toBe(1);
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(path.join(worktree.path, name), body);
    }
    git(worktree.path, "add", "-A");
    git(worktree.path, "commit", "-q", "-m", "round 1");
    await syncWorkboardAgentEnded({
      store: ticket.store,
      event: { runId: running.runId, success: true, messages: doneReport },
      context: { runId: running.runId, sessionKey: running.sessionKey },
      readSessions: endedSession(),
    });
    await ticket.handoffs.resume(ticket.warn);
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
    await postVerdict(ticket.store, ticket.card.id);
    await ticket.store.upsertBoard({ id: "default", orchestration: { operatorDelegate: CHEF } });
    const move = expectDefined(
      createWorkboardTools({ store: ticket.store, context: { agentId: "chef" } }).find(
        (tool) => tool.name === "workboard_move",
      ),
      "workboard_move",
    );
    return {
      ...ticket,
      acceptedHead: worktree.rework?.startCommit ?? "",
      delegateAccept: () => move.execute("accept", { id: ticket.card.id, status: "done" }),
    };
  }

  it("lets the delegate accept a conflict round that left the accepted flow reports byte for byte", async () => {
    const ticket = await nextRound("accept", { "AGENTS.md": "merged\n" });

    await ticket.delegateAccept();

    const accepted = expectDefined(await ticket.store.get(ticket.card.id), "accepted card");
    expect(accepted.status).toBe("done");
    expect(accepted.metadata?.comments?.at(-1)?.body).toBe(
      `Accepted by chef for the operator (board delegation). The flow reports (${FLOW}) are unchanged since the operator accepted round 0 at ${ticket.acceptedHead.slice(0, 12)}.`,
    );
  });

  it("leaves a round that changes an accepted flow report to the operator", async () => {
    const ticket = await nextRound("accept", { [FLOW]: "<p>flow, changed</p>" });

    await expect(ticket.delegateAccept()).rejects.toThrow(
      `This pull request changes a flow report (${FLOW}), so the operator decides it.`,
    );
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
  });

  it("leaves an unchanged flow report to the operator when no earlier round was accepted", async () => {
    const ticket = await nextRound("rework", { "AGENTS.md": "fixed\n" });

    await expect(ticket.delegateAccept()).rejects.toThrow(
      `This pull request changes a flow report (${FLOW}), so the operator decides it.`,
    );
    expect((await ticket.store.get(ticket.card.id))?.status).toBe("review");
  });
});

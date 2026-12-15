// Workboard tests cover merging accepted rounds on a board that opts in with orchestration.mergeAccepted (FAC-79).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { PULL_REQUEST_SYNC_INTERVAL_MS } from "./node-ticket-pr-state.js";
import { nodeTicketTarget } from "./node-ticket.js";
import {
  doneReport,
  endedSession,
  finishNodeTicket,
  git,
  postVerdict,
  removeTempRoots,
} from "./node-ticket.test-support.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

afterEach(() => {
  vi.useRealTimers();
  removeTempRoots();
});

const PR = "https://github.com/acme/app/pull/7";
const CHEF = { agentId: "chef", automationJobId: "job-chef" };

async function chefMovesDone(store: WorkboardStore, id: string) {
  const move = expectDefined(
    createWorkboardTools({ store, context: { agentId: "chef" } }).find(
      (tool) => tool.name === "workboard_move",
    ),
    "workboard_move",
  );
  await move.execute("accept", { id, status: "done" });
}

/**
 * A rung a round the board's operator delegate accepted, published as a
 * draft PR whose checks passed, on a board with or without `mergeAccepted`.
 */
async function delegateAccepted(mergeAccepted: boolean) {
  // Only the clock is fake, so a sync pass can skip its interval.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  const ticket = await finishNodeTicket({});
  const { store, card, github } = ticket;
  await ticket.handoffs.resume(ticket.warn);
  await store.upsertBoard({
    id: "default",
    orchestration: { operatorDelegate: CHEF, ...(mergeAccepted ? { mergeAccepted } : {}) },
  });
  git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  github.tokens.set("acme/app", "token-app");
  await postVerdict(store, card.id, "Verdict: accept");
  await chefMovesDone(store, card.id);
  await ticket.handoffs.resume(ticket.warn);
  const handoff = async () => {
    const value = nodeTicketTarget(expectDefined(await store.get(card.id), "card"))?.worktree
      ?.handoff;
    return value?.phase === "published" ? value : undefined;
  };
  github.openPulls.push(PR);
  github.draftPulls.add(PR);
  github.queue.pullHeads.set(PR, expectDefined((await handoff())?.headCommit, "published head"));
  github.queue.pullChecks.set(PR, "SUCCESS");
  /** One handoff pass after the sync interval elapsed. */
  const syncPass = async () => {
    vi.setSystemTime(Date.now() + PULL_REQUEST_SYNC_INTERVAL_MS);
    await ticket.handoffs.resume(ticket.warn);
  };
  const comments = async () =>
    (await store.get(card.id))?.metadata?.comments?.map((comment) => comment.body) ?? [];
  return { ...ticket, handoff, syncPass, comments };
}

describe("merging accepted rounds on a mergeAccepted board", () => {
  it("keeps mergeAccepted operator-set: saved, carried, refused when invalid, cleared with false", async () => {
    const store = createWorkboardSqliteTestStore();
    const setting = async () =>
      (await store.listBoards()).boards.find((board) => board.id === "app")?.orchestration
        ?.mergeAccepted;
    await store.upsertBoard({ id: "app", orchestration: { mergeAccepted: true } });
    await store.upsertBoard({ id: "app", orchestration: { operatorDelegate: CHEF } });
    await expect(setting()).resolves.toBe(true);
    await expect(
      store.upsertBoard({ id: "app", orchestration: { mergeAccepted: "yes" } }),
    ).rejects.toThrow("mergeAccepted must be true, false, or null.");
    await store.upsertBoard({ id: "app", orchestration: { mergeAccepted: false } });
    await expect(setting()).resolves.toBeUndefined();
  });

  it("marks the delegate's draft PR ready, then merges it once its checks pass", async () => {
    const ticket = await delegateAccepted(true);
    expect((await ticket.handoff())?.pullRequest?.state).toBe("draft");

    await ticket.syncPass();
    expect(ticket.github.draftPulls.has(PR)).toBe(false);
    expect(ticket.github.merges).toEqual([]);

    await ticket.syncPass();
    expect(ticket.warn).not.toHaveBeenCalled();
    const merge = expectDefined(ticket.github.merges[0], "merge");
    expect(ticket.github.merges).toHaveLength(1);
    expect((await ticket.handoff())?.pullRequest).toMatchObject({
      state: "merged",
      mergeCommit: merge.sha,
      autoMerged: true,
    });
    expect((await ticket.comments()).at(-1)).toContain(
      `**Auto-merged** as ${merge.sha.slice(0, 7)}: the round was accepted`,
    );
  });

  it("leaves a board without mergeAccepted to the operator: the draft stays and nothing merges", async () => {
    const ticket = await delegateAccepted(false);

    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(ticket.github.draftPulls.has(PR)).toBe(true);
    expect(ticket.github.merges).toEqual([]);
    expect((await ticket.handoff())?.pullRequest?.state).toBe("draft");
  });

  it("turns a sibling-induced conflict into a merge round naming the file, and merges that round's accept", async () => {
    const ticket = await delegateAccepted(true);
    const { store, card, github, repos } = ticket;
    // A sibling PR merged a change to the same file after the publish.
    writeFileSync(path.join(repos.origin, "parser.py"), "sibling\n");
    git(repos.origin, "add", "-A");
    git(repos.origin, "commit", "-q", "-m", "sibling");
    github.conflictingPulls.add(PR);

    await ticket.syncPass();
    const reopened = expectDefined(await store.get(card.id), "reopened card");
    expect(reopened.status).toBe("todo");
    expect((await ticket.comments()).at(-1)).toContain(
      `${PR} no longer merges into its base branch. Conflicting files: \`parser.py\`.`,
    );
    expect(github.merges).toEqual([]);

    // The merge round starts on the next pass, resolves the conflict, and reports done.
    await ticket.handoffs.resume(ticket.warn);
    const running = expectDefined(await store.get(card.id), "running card");
    expect(running.status).toBe("running");
    const reworkTree = expectDefined(nodeTicketTarget(running)?.worktree?.path, "rework worktree");
    git(reworkTree, "fetch", "-q", "origin");
    expect(() => git(reworkTree, "merge", "-q", "origin/main")).toThrow();
    writeFileSync(path.join(reworkTree, "parser.py"), "ok\nsibling\n");
    git(reworkTree, "add", "-A");
    git(reworkTree, "commit", "-q", "--no-edit");
    await syncWorkboardAgentEnded({
      store,
      event: { runId: running.runId, success: true, messages: doneReport },
      context: { runId: running.runId, sessionKey: running.sessionKey },
      readSessions: endedSession(),
    });
    await ticket.handoffs.resume(ticket.warn);
    await postVerdict(store, card.id, "Verdict: accept");
    await chefMovesDone(store, card.id);
    await ticket.handoffs.resume(ticket.warn);

    const merged = expectDefined((await ticket.handoff())?.headCommit, "merge round head");
    github.conflictingPulls.delete(PR);
    github.queue.pullHeads.set(PR, merged);
    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(github.merges).toEqual([{ url: PR, sha: expect.any(String) }]);
    expect((await store.get(card.id))?.status).toBe("done");
    expect((await ticket.handoff())?.pullRequest?.state).toBe("merged");
  });
});

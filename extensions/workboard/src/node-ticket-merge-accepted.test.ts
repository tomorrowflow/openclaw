// Workboard tests cover merging accepted rounds on a board that opts in with orchestration.mergeAccepted (FAC-79).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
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
 * A rung a round the board's operator delegate accepted after the board
 * automation's `verdict`, published as a draft PR whose checks passed, on a
 * board with or without `mergeAccepted`.
 */
async function delegateAccepted(
  mergeAccepted: boolean,
  verdict = "Verdict: accept",
  delegateVerdict?: string,
) {
  // Only the clock is fake, so a sync pass can skip its interval.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  const ticket = await finishNodeTicket({});
  const { store, card, github } = ticket;
  await ticket.handoffs.resume(ticket.warn);
  await store.upsertBoard(
    {
      id: "default",
      orchestration: { operatorDelegate: CHEF, ...(mergeAccepted ? { mergeAccepted } : {}) },
    },
    { admin: true },
  );
  git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  github.tokens.set("acme/app", "token-app");
  await postVerdict(store, card.id, verdict);
  if (delegateVerdict) {
    await store.addComment(card.id, { body: delegateVerdict }, undefined, "agent:chef");
  }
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
  it("keeps mergeAccepted operator-set: saved with its start, carried, refused when invalid, cleared with false", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    const store = createWorkboardSqliteTestStore();
    const setting = async () => {
      const orchestration = (await store.listBoards()).boards.find(
        (board) => board.id === "app",
      )?.orchestration;
      return [orchestration?.mergeAccepted, orchestration?.mergeAcceptedSince];
    };
    const admin = { admin: true };
    await store.upsertBoard(
      { id: "app", orchestration: { mergeAccepted: true, mergeAcceptedSince: 5 } },
      admin,
    );
    vi.setSystemTime(2_000);
    await store.upsertBoard({ id: "app", orchestration: { operatorDelegate: CHEF } });
    await store.upsertBoard({ id: "app", orchestration: { mergeAccepted: true } }, admin);
    await expect(setting()).resolves.toEqual([true, 1_000]);
    await expect(
      store.upsertBoard({ id: "app", orchestration: { mergeAccepted: "yes" } }, admin),
    ).rejects.toThrow("mergeAccepted must be true, false, or null.");
    await store.upsertBoard({ id: "app", orchestration: { mergeAccepted: false } }, admin);
    await expect(setting()).resolves.toEqual([undefined, undefined]);
    await store.upsertBoard({ id: "app", orchestration: { mergeAccepted: true } }, admin);
    await expect(setting()).resolves.toEqual([true, 2_000]);
  });

  it("refuses mergeAccepted from an agent's board tool", async () => {
    const store = createWorkboardSqliteTestStore();
    const boardCreate = expectDefined(
      createWorkboardTools({ store, context: { agentId: "dev" } }).find(
        (tool) => tool.name === "workboard_board_create",
      ),
      "board create tool",
    );
    expect(
      Value.Check(boardCreate.parameters, { id: "app", orchestration: { mergeAccepted: true } }),
    ).toBe(false);
    await expect(
      boardCreate.execute("call-on", { id: "app", orchestration: { mergeAccepted: true } }),
    ).rejects.toThrow("needs operator.admin");
    await boardCreate.execute("call-board", { id: "app", orchestration: { autoDecompose: true } });
    const board = (await store.listBoards()).boards.find((entry) => entry.id === "app");
    expect(board?.orchestration?.mergeAccepted).toBeUndefined();

    // The operator turned it on; an agent can neither turn it off nor keep it from carrying.
    await store.upsertBoard({ id: "app", orchestration: { mergeAccepted: true } }, { admin: true });
    await expect(
      boardCreate.execute("call-off", { id: "app", orchestration: { mergeAccepted: false } }),
    ).rejects.toThrow("needs operator.admin");
    await boardCreate.execute("call-edit", { id: "app", orchestration: { maxActivePerOwner: 2 } });
    const kept = (await store.listBoards()).boards.find((entry) => entry.id === "app");
    expect(kept?.orchestration?.mergeAccepted).toBe(true);
  });

  it("leaves a delegate's accept of a reworked round to the operator, with one notice saying why", async () => {
    const ticket = await delegateAccepted(true, "Verdict: rework: tests are broken");

    await ticket.syncPass();
    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(ticket.github.merges).toEqual([]);
    const notices = (await ticket.comments()).filter((body) =>
      body.includes("needs the operator's merge"),
    );
    expect(notices).toEqual([expect.stringContaining("the board automation's verdict was rework")]);
  });

  it("leaves an accept to the operator when the delegate posted the round's verdict itself", async () => {
    const ticket = await delegateAccepted(
      true,
      "Verdict: rework: tests are broken",
      "Verdict: accept",
    );

    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(ticket.github.merges).toEqual([]);
    expect(
      (await ticket.comments()).filter((body) => body.includes("needs the operator's merge")),
    ).toEqual([expect.stringContaining("the operator delegate posted the round's verdict itself")]);
  });

  it("merges no accept made before the board turned mergeAccepted on", async () => {
    const ticket = await delegateAccepted(false);
    await ticket.store.upsertBoard(
      { id: "default", orchestration: { mergeAccepted: true } },
      { admin: true },
    );

    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(ticket.github.draftPulls.has(PR)).toBe(true);
    expect(ticket.github.merges).toEqual([]);
  });

  it("re-runs failed workflow runs once they completed, and not again after a base branch flap", async () => {
    const ticket = await delegateAccepted(true);
    const { github } = ticket;
    await ticket.syncPass();
    const head = expectDefined((await ticket.handoff())?.headCommit, "published head");
    github.queue.pullChecks.set(PR, "FAILURE");
    github.queue.failedChecks.set(head, [{ id: 11, name: "test" }]);
    const reruns = () =>
      github.requests.filter(
        (request) => request.method === "POST" && request.url.includes("/rerun"),
      );
    // A sibling job of the failed one still runs, so the run cannot be re-run yet.
    github.actionsRuns.set(head, [null, "failure"]);
    await ticket.syncPass();
    expect(reruns()).toEqual([]);

    github.actionsRuns.set(head, ["success", "failure"]);
    await ticket.syncPass();
    expect(reruns().map((request) => request.url)).toEqual([
      expect.stringMatching(/\/actions\/runs\/2\/rerun-failed-jobs$/),
    ]);
    expect((await ticket.comments()).at(-1)).toContain("re-ran the failed jobs once");

    github.queue.baseChecks = "FAILURE";
    await ticket.syncPass();
    github.queue.baseChecks = "SUCCESS";
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(reruns()).toHaveLength(1);
    expect((await ticket.comments()).at(-1)).toContain("Failed again after one re-run");
  });

  it("tells the operator once when a PR sent back to done still conflicts", async () => {
    const ticket = await delegateAccepted(true);
    const { store, card, github } = ticket;
    await ticket.syncPass();
    github.conflictingPulls.add(PR);
    await ticket.syncPass();
    expect((await store.get(card.id))?.status).toBe("todo");
    await store.move(card.id, "done", undefined);

    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    expect(github.merges).toEqual([]);
    const notices = (await ticket.comments()).filter((body) =>
      body.includes("conflicts with its base branch"),
    );
    expect(notices).toEqual([expect.stringContaining("move the card to todo")]);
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

  it("turns mergeAccepted off with one notice when a merge the merge step made regresses", async () => {
    const ticket = await delegateAccepted(true);
    await ticket.syncPass();
    await ticket.syncPass();
    const merge = expectDefined(ticket.github.merges[0], "merge");
    const setting = async () => {
      const orchestration = await ticket.store.boardOrchestration("default");
      return [orchestration?.mergeAccepted, orchestration?.mergeAcceptedSince];
    };
    expect((await setting())[0]).toBe(true);

    ticket.github.baseHistory.push(
      {
        oid: "r".repeat(40),
        message: `Revert "fix parser (#7)"\n\nThis reverts commit ${merge.sha}.`,
      },
      { oid: merge.sha, message: "fix parser (#7)", checks: "SUCCESS", parentChecks: "SUCCESS" },
    );
    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    await expect(setting()).resolves.toEqual([undefined, undefined]);
    expect((await ticket.handoff())?.pullRequest?.regression).toMatchObject({ kind: "revert" });
    const notices = (await ticket.comments()).filter((body) => body.includes("**Regression:**"));
    expect(notices).toEqual([
      expect.stringContaining("The board stopped merging accepted rounds (mergeAccepted is off)"),
    ]);
  });

  it("tells the operator once per head when the PR's checks stay pending for 6 hours", async () => {
    const ticket = await delegateAccepted(true);
    const { github } = ticket;
    await ticket.syncPass();
    github.queue.pullChecks.set(PR, "PENDING");
    const stuck = async () =>
      (await ticket.comments()).filter((body) => body.includes("have not finished"));

    await ticket.syncPass();
    vi.setSystemTime(Date.now() + 5 * 60 * 60_000);
    await ticket.syncPass();
    expect(await stuck()).toEqual([]);

    vi.setSystemTime(Date.now() + 60 * 60_000);
    await ticket.syncPass();
    await ticket.syncPass();
    expect(await stuck()).toEqual([expect.stringContaining("the merge waits for them")]);

    github.queue.pullChecks.set(PR, "SUCCESS");
    await ticket.syncPass();
    expect(ticket.warn).not.toHaveBeenCalled();
    expect(github.merges).toHaveLength(1);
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

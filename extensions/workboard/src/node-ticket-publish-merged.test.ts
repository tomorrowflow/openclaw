// Workboard tests cover publishing a conflict round whose PR someone merged while it waited.
import { afterEach, describe, expect, it } from "vitest";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { PULL_REQUEST_SYNC_INTERVAL_MS } from "./node-ticket-pr-state.js";
import {
  doneReport,
  endedSession,
  finishNodeTicket,
  git,
  postVerdict,
  removeTempRoots,
} from "./node-ticket.test-support.js";

afterEach(() => {
  removeTempRoots();
});

const PR = "https://github.com/acme/app/pull/7";

/**
 * The PR state sync reopens a published ticket whose PR conflicts with main.
 * The round runs, optionally with a commit of its own, and waits in review
 * while the operator resolves the conflict by hand and merges the PR; then
 * someone accepts the round (GLB-1.61).
 */
async function acceptConflictRoundAfterHandMerge(params: { ownCommit: boolean }) {
  let clock = Date.now();
  const ticket = await finishNodeTicket({ now: () => clock });
  const { store, card, repos, handoffs, warn, github } = ticket;
  const branch = `factory/${card.id}`;
  await handoffs.resume(warn);
  await postVerdict(store, card.id);
  git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  github.tokens.set("acme/app", "token-app");
  await store.move(card.id, "done", undefined);
  await handoffs.resume(warn);
  github.openPulls.push(PR);
  github.conflictingPulls.add(PR);
  clock += PULL_REQUEST_SYNC_INTERVAL_MS;
  await handoffs.resume(warn);
  // Back to real time, so the round's import precedes the verdict comments.
  clock = Date.now();
  await handoffs.resume(warn);
  const running = await store.get(card.id);
  expect(running?.status).toBe("running");
  if (params.ownCommit) {
    const tree = running?.metadata?.automation?.target?.worktree?.path ?? "";
    git(tree, "commit", "-q", "--allow-empty", "-m", "Fix X too");
  }
  await syncWorkboardAgentEnded({
    store,
    event: { runId: running?.runId, success: true, messages: doneReport },
    context: { runId: running?.runId, sessionKey: running?.sessionKey },
    readSessions: endedSession(),
  });
  await handoffs.resume(warn);
  git(repos.origin, "commit", "-q", "--allow-empty", "-m", "hand resolution");
  const handHead = git(repos.origin, "rev-parse", "HEAD");
  git(repos.origin, "update-ref", `refs/heads/${branch}`, handHead);
  github.openPulls.splice(github.openPulls.indexOf(PR), 1);
  github.conflictingPulls.delete(PR);
  github.closedPulls.push({ html_url: PR, sha: handHead, merged: true });

  await postVerdict(store, card.id);
  await store.move(card.id, "done", undefined);
  await handoffs.resume(warn);
  return { repos, branch, handHead, stored: await store.get(card.id) };
}

describe("node ticket draft PR after a hand merge", () => {
  it("finishes a conflict round on the PR someone merged meanwhile, without pushing over it", async () => {
    const { repos, branch, handHead, stored } = await acceptConflictRoundAfterHandMerge({
      ownCommit: false,
    });

    expect(stored?.status).toBe("done");
    expect(stored?.metadata?.automation?.target?.worktree?.handoff).toMatchObject({
      phase: "published",
      pullRequestUrl: PR,
    });
    expect(git(repos.origin, "rev-parse", branch)).toBe(handHead);
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain(
      `${PR} was already merged at ${handHead.slice(0, 12)}. This round only merged the base branch`,
    );
  });

  it("never reports a conflict round with its own commits as delivered by the merged PR", async () => {
    const { stored } = await acceptConflictRoundAfterHandMerge({ ownCommit: true });

    expect(stored?.status).toBe("blocked");
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain("Draft PR failed");
  });
});

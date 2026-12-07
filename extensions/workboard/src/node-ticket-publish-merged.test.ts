// Workboard tests cover publishing a merge-only round whose PR someone merged while it waited.
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import {
  acceptImportedTicket,
  doneReport,
  endedSession,
  git,
  postVerdict,
  removeTempRoots,
} from "./node-ticket.test-support.js";

afterEach(() => {
  removeTempRoots();
});

describe("node ticket draft PR after a merge", () => {
  it("finishes a merge-only round on the PR someone merged meanwhile, without pushing over it", async () => {
    const { store, card, repos, worktree, handoffs, warn, github, gateway } =
      await acceptImportedTicket();
    const branch = `factory/${card.id}`;
    github.tokens.set("acme/app", "token-app");
    await handoffs.resume(warn);
    const pullUrl = "https://github.com/acme/app/pull/7";
    github.openPulls.push(pullUrl);
    git(repos.origin, "commit", "-q", "--allow-empty", "-m", "main moved");
    await store.move(card.id, "todo", undefined);
    await store.addComment(card.id, { body: "Resolve the conflict with main." });
    const result = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run: vi.fn() },
      nodeTickets: gateway,
      options: { cardId: card.id, now: Date.now() },
    });
    git(worktree, "merge", "-q", "--no-ff", "-m", "Merge origin/main", "origin/main");
    const { runId, sessionKey } = result.started[0] ?? {};
    await syncWorkboardAgentEnded({
      store,
      event: { runId, success: true, messages: doneReport },
      context: { runId, sessionKey },
      readSessions: endedSession(),
    });
    await handoffs.resume(warn);
    // While the round waits in review, the operator resolves the conflict by hand and merges the PR.
    git(repos.origin, "commit", "-q", "--allow-empty", "-m", "hand resolution");
    const handHead = git(repos.origin, "rev-parse", "HEAD");
    git(repos.origin, "update-ref", `refs/heads/${branch}`, handHead);
    github.openPulls.splice(github.openPulls.indexOf(pullUrl), 1);
    github.closedPulls.push({ html_url: pullUrl, sha: handHead, merged: true });

    await postVerdict(store, card.id);
    await store.move(card.id, "done", undefined);
    await handoffs.resume(warn);

    const stored = await store.get(card.id);
    expect(stored?.status).toBe("done");
    expect(stored?.metadata?.automation?.target?.worktree?.handoff).toMatchObject({
      phase: "published",
      pullRequestUrl: pullUrl,
    });
    expect(git(repos.origin, "rev-parse", branch)).toBe(handHead);
    expect(stored?.metadata?.comments?.at(-1)?.body).toContain(
      `${pullUrl} was already merged at ${handHead.slice(0, 12)}. This round only merged the base branch`,
    );
  });
});

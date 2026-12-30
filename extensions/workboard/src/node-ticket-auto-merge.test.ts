// Workboard tests cover merging agent-accepted rung c PRs one at a time, halted by a red base branch.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import type {
  WorkboardAutoMergeWaitRecord,
  WorkboardCard,
  WorkboardVerifierSettings,
} from "@openclaw/workboard-contract";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactOperatorCard } from "./card-redaction.js";
import { createWorkboardFeedService } from "./feed-service.js";
import { collectFeedFacts, type WorkboardCardFeed } from "./feed.js";
import { runAutoMergeQueue } from "./node-ticket-auto-merge.js";
import { PULL_REQUEST_SYNC_INTERVAL_MS } from "./node-ticket-pr-state.js";
import {
  createFakeGitHub,
  createLocalNodeGateway,
  finishNodeTicket,
  git,
  postVerdict,
  publishedRounds,
  removeTempRoots,
} from "./node-ticket.test-support.js";
import { projectWorkboardOverview } from "./overview.js";
import type { PublishedReviewRound } from "./review-decisions.js";
import { createWorkboardTools } from "./tools.js";

const roots: string[] = [];

afterEach(() => {
  removeTempRoots();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const PR = "https://github.com/acme/app/pull/7";

type LoadAdapter = PluginRuntime["channel"]["outbound"]["loadAdapter"];
type Adapter = NonNullable<Awaited<ReturnType<LoadAdapter>>>;
type SendText = NonNullable<Adapter["sendText"]>;
type SendPayload = NonNullable<Adapter["sendPayload"]>;

/**
 * A docs ticket at `rung` the agent dev accepted after posting the round's
 * verdict itself, with its ready PR open on GitHub, on a board with or
 * without `mergeAccepted`.
 */
async function acceptedTicket(rung: "b" | "c", mergeAccepted = false) {
  let clock = Date.now();
  const ticket = await finishNodeTicket({ now: () => clock, docsRung: rung });
  await ticket.handoffs.resume(ticket.warn);
  if (mergeAccepted) {
    await ticket.store.upsertBoard(
      { id: "default", orchestration: { mergeAccepted } },
      { admin: true },
    );
  }
  await postVerdict(ticket.store, ticket.card.id);
  git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  ticket.github.tokens.set("acme/app", "token-app");
  const move = expectDefined(
    createWorkboardTools({ store: ticket.store, context: { agentId: "dev" } }).find(
      (tool) => tool.name === "workboard_move",
    ),
    "workboard_move",
  );
  await move.execute("accept", { id: ticket.card.id, status: "done" });
  await ticket.handoffs.resume(ticket.warn);
  const handoff = async () => {
    const value = (await ticket.store.get(ticket.card.id))?.metadata?.automation?.target?.worktree
      ?.handoff;
    return value?.phase === "published" ? value : undefined;
  };
  const accepted = expectDefined((await handoff())?.headCommit, "published head");
  ticket.github.openPulls.push(PR);
  ticket.github.queue.pullHeads.set(PR, accepted);
  /** One handoff pass after the sync interval elapsed. */
  const syncPass = async () => {
    clock += PULL_REQUEST_SYNC_INTERVAL_MS;
    await ticket.handoffs.resume(ticket.warn);
  };
  const lastComment = async () =>
    (await ticket.store.get(ticket.card.id))?.metadata?.comments?.at(-1)?.body;
  return { ...ticket, accepted, handoff, syncPass, lastComment, now: () => clock };
}

describe("rung c auto-merge", () => {
  it("merges the accepted commit once its checks and the base branch are green, then keeps the sample", async () => {
    const ticket = await acceptedTicket("c");
    const onMerged = vi.fn(async () => {});
    ticket.store.onMerged = onMerged;
    expect((await ticket.handoff())?.pullRequest?.state).toBe("open");

    // Pending checks hold the queue without a notice.
    ticket.github.queue.pullChecks.set(PR, "PENDING");
    await ticket.syncPass();
    expect(ticket.github.merges).toEqual([]);

    // A red base branch halts it, with one notice.
    ticket.github.queue.pullChecks.set(PR, "SUCCESS");
    ticket.github.queue.baseChecks = "FAILURE";
    await ticket.syncPass();
    await ticket.syncPass();
    expect(ticket.github.merges).toEqual([]);
    expect((await ticket.handoff())?.pullRequest?.autoMergeWait).toEqual({
      reason: "base_red",
      since: expect.any(Number),
    });
    const notices = (await ticket.store.get(ticket.card.id))?.metadata?.comments?.filter(
      (comment) => comment.body.startsWith("**Auto-merge waits:**"),
    );
    expect(notices).toHaveLength(1);

    ticket.github.queue.baseChecks = "SUCCESS";
    await ticket.syncPass();

    expect(ticket.warn).not.toHaveBeenCalled();
    const merge = expectDefined(ticket.github.merges[0], "merge");
    expect(ticket.github.merges).toHaveLength(1);
    expect(
      ticket.github.requests.find((request) => request.url.endsWith("/pulls/7/merge")),
    ).toMatchObject({
      method: "PUT",
      auth: "Bearer token-app",
      body: { merge_method: "merge", sha: ticket.accepted },
    });
    const pullRequest = (await ticket.handoff())?.pullRequest;
    expect(pullRequest).toEqual({
      state: "merged",
      checkedAt: expect.any(Number),
      mergedAt: expect.any(Number),
      mergeCommit: merge.sha,
      autoMerged: true,
    });
    expect(await ticket.lastComment()).toContain(
      `**Auto-merged** at rung c as ${merge.sha.slice(0, 7)}`,
    );
    expect(onMerged).toHaveBeenCalledOnce();
    expect((await ticket.store.mergeDigest({}, ticket.now())).classes).toEqual([
      {
        taskClass: "docs",
        merges: [
          expect.objectContaining({
            cardId: ticket.card.id,
            pullRequestUrl: PR,
            autoMerged: true,
            revertCommand: `git revert -m 1 ${merge.sha}`,
          }),
        ],
      },
    ]);

    // A sampled rung c PR stays on Needs you after its merge until it is read.
    const card = expectDefined(await ticket.store.get(ticket.card.id), "card");
    const sampled: WorkboardCard = {
      ...card,
      reviewDecisions: card.reviewDecisions?.map((row) =>
        row.kind === "operator_decision" ? { ...row, sampled: true } : row,
      ),
    };
    expect(
      projectWorkboardOverview(
        [redactOperatorCard(sampled, false)],
        [{ id: "default" }],
        "default",
        ticket.now(),
      ).needsYou.map((entry) => [entry.cardId, entry.reason]),
    ).toEqual([[card.id, "sampled"]]);
  });

  it("passes over a PR whose head moved, and never merges a rung b accept", async () => {
    const moved = await acceptedTicket("c");
    moved.github.queue.pullChecks.set(PR, "SUCCESS");
    moved.github.queue.pullHeads.set(PR, "f".repeat(40));
    await moved.syncPass();
    expect(moved.github.merges).toEqual([]);
    expect(await moved.lastComment()).toContain("no longer the accepted commit");

    const atB = await acceptedTicket("b");
    atB.github.queue.pullChecks.set(PR, "SUCCESS");
    await atB.syncPass();
    expect(atB.github.merges).toEqual([]);
    expect((await atB.handoff())?.pullRequest?.state).toBe("open");
  });

  it("leaves an agent's rung b accept on a mergeAccepted board to the operator without a notice, and still merges rung c", async () => {
    const atB = await acceptedTicket("b", true);
    atB.github.queue.pullChecks.set(PR, "SUCCESS");
    const before = await atB.lastComment();
    await atB.syncPass();
    await atB.syncPass();
    expect(atB.warn).not.toHaveBeenCalled();
    expect(atB.github.merges).toEqual([]);
    expect((await atB.handoff())?.pullRequest).toMatchObject({ state: "open" });
    expect((await atB.handoff())?.pullRequest?.autoMergeWait).toBeUndefined();
    expect(await atB.lastComment()).toBe(before);

    const atC = await acceptedTicket("c", true);
    atC.github.queue.pullChecks.set(PR, "SUCCESS");
    await atC.syncPass();
    expect(atC.warn).not.toHaveBeenCalled();
    expect(atC.github.merges).toHaveLength(1);
    expect((await atC.handoff())?.pullRequest?.state).toBe("merged");
  });
});

/** A fake GitHub with a host clone whose origin is acme/app, for queue runs without a store. */
function acmeQueue() {
  const github = createFakeGitHub("/unused");
  github.tokens.set("acme/app", "token-app");
  const hostRepoPath = mkdtempSync(path.join(os.tmpdir(), "workboard-auto-merge-"));
  roots.push(hostRepoPath);
  git(hostRepoPath, "init", "-q");
  git(hostRepoPath, "remote", "add", "origin", "git@github.com:acme/app.git");
  const stored = new Map<string, WorkboardCard>();
  const store = {
    recordMerge: vi.fn(async () => undefined),
    setAutoMergeWait: vi.fn(),
    get: vi.fn(async (id: string) => stored.get(id)),
    addComment: vi.fn(),
  };
  const warn = vi.fn();
  /** An agent-accepted rung c card whose open PR `number` is on GitHub with green checks. */
  const candidate = (
    number: number,
    options: {
      publishedAt?: number;
      checks?: string;
      wait?: WorkboardAutoMergeWaitRecord;
      checksRerunHead?: string;
      conflictReworkAt?: number;
      /** The published round, decided by the operator or the board's delegate when not the agent. */
      round?: Partial<PublishedReviewRound>;
      delegate?: `agent:${string}`;
    } = {},
  ): WorkboardCard => {
    const url = `https://github.com/acme/app/pull/${number}`;
    github.openPulls.push(url);
    github.queue.pullHeads.set(url, `head-${number}`);
    github.queue.pullChecks.set(url, options.checks ?? "SUCCESS");
    const card: WorkboardCard = {
      id: `card-${number}`,
      title: `PR ${number}`,
      status: "done",
      priority: "normal",
      labels: ["class:docs"],
      position: 0,
      createdAt: 0,
      updatedAt: 0,
      metadata: {
        automation: {
          target: {
            kind: "node-claude",
            nodeId: "node",
            repoPath: "/repo",
            worktreesRoot: "/wt",
            hostRepoPath,
            worktree: {
              path: `/wt/${number}`,
              branch: `factory/${number}`,
              baseCommit: "a",
              rung: "c",
              handoff: {
                phase: "published",
                headCommit: `head-${number}`,
                importedAt: 0,
                publishedAt: options.publishedAt ?? number,
                pullRequestUrl: url,
                pullRequest: {
                  state: "open",
                  checkedAt: 0,
                  ...(options.wait ? { autoMergeWait: options.wait } : {}),
                  ...(options.checksRerunHead ? { checksRerunHead: options.checksRerunHead } : {}),
                },
                ...(options.conflictReworkAt === undefined
                  ? {}
                  : { conflictReworkAt: options.conflictReworkAt }),
              },
            },
          },
        },
      },
      reviewDecisions: publishedRounds([
        {
          round: 0,
          verdict: "accept",
          decidedBy: "agent",
          rung: "c",
          publishedAt: options.publishedAt ?? number,
          ...options.round,
        },
      ]).map((row) =>
        row.kind === "operator_decision" && options.delegate
          ? Object.assign(row, { delegate: options.delegate })
          : row,
      ),
    };
    stored.set(card.id, card);
    return card;
  };
  const run = (
    cards: WorkboardCard[],
    heldPaths?: string[],
    mergeAccepted?: true,
    verifier?: WorkboardVerifierSettings,
  ) =>
    runAutoMergeQueue({
      store,
      github: github.access,
      cards,
      boards: [
        {
          id: "default",
          orchestration: {
            ...(heldPaths ? { heldPaths } : {}),
            ...(mergeAccepted
              ? {
                  mergeAccepted,
                  mergeAcceptedSince: 0,
                  operatorDelegate: { agentId: "chef", automationJobId: "job-chef" },
                }
              : {}),
            ...(verifier ? { verifier } : {}),
          },
        },
      ],
      now: () => 1,
      warn,
    });
  const fileReads = () =>
    github.requests.filter((request) => request.url.includes("/files?")).length;
  return { github, store, warn, candidate, run, fileReads };
}

describe("runAutoMergeQueue order", () => {
  it("merges the oldest mergeable PR only, passing over one whose checks failed", async () => {
    const queue = acmeQueue();
    const cards = [
      queue.candidate(9, { publishedAt: 0, checks: "FAILURE" }),
      queue.candidate(8, { publishedAt: 1 }),
      queue.candidate(7, { publishedAt: 2 }),
    ];

    await queue.run(cards);

    expect(queue.store.setAutoMergeWait).toHaveBeenCalledWith(
      "card-9",
      expect.objectContaining({ wait: { reason: "checks_failed" } }),
    );
    expect(queue.github.merges.map((merge) => merge.url)).toEqual([
      "https://github.com/acme/app/pull/8",
    ]);
  });
});

describe("runAutoMergeQueue on a mergeAccepted board", () => {
  const waits = (queue: ReturnType<typeof acmeQueue>) =>
    queue.store.setAutoMergeWait.mock.calls.map(([id, input]) => [id, input.wait, input.notice]);
  const reruns = (queue: ReturnType<typeof acmeQueue>) =>
    queue.github.requests
      .filter((request) => request.method === "POST" && request.url.includes("/rerun"))
      .map((request) => request.url.replace("https://api.github.com/repos/acme/app", ""));

  it("re-runs each failed workflow run once per head, then names the checks that failed again", async () => {
    const first = acmeQueue();
    const failing = first.candidate(5, { checks: "FAILURE" });
    first.github.queue.failedChecks.set("head-5", [
      { id: 11, name: "check" },
      { id: 12, name: "lint" },
    ]);
    first.github.actionsRuns.set("head-5", ["failure", "success", "failure"]);
    await first.run([failing], undefined, true);
    expect(reruns(first)).toEqual([
      "/actions/runs/1/rerun-failed-jobs",
      "/actions/runs/3/rerun-failed-jobs",
    ]);
    expect(waits(first)).toEqual([
      [
        "card-5",
        { reason: "checks_rerun", headCommit: "head-5" },
        expect.stringContaining(
          "Re-ran: [check](https://github.com/acme/app/runs/11), [lint](https://github.com/acme/app/runs/12).",
        ),
      ],
    ]);
    expect(first.store.setAutoMergeWait.mock.calls[0]?.[1]).toMatchObject({
      checksRerunHead: "head-5",
    });

    // The re-run head outlives a later wait, such as a red base branch.
    const again = acmeQueue();
    const reran = again.candidate(5, {
      checks: "FAILURE",
      wait: { reason: "base_red", since: 1 },
      checksRerunHead: "head-5",
    });
    again.github.queue.failedChecks.set("head-5", [{ id: 13, name: "check" }]);
    again.github.actionsRuns.set("head-5", ["failure"]);
    await again.run([reran], undefined, true);
    expect(reruns(again)).toEqual([]);
    expect(waits(again)).toEqual([
      [
        "card-5",
        { reason: "checks_failed" },
        expect.stringContaining(
          "Failed again after one re-run: [check](https://github.com/acme/app/runs/13).",
        ),
      ],
    ]);

    // Without the board setting a failure is passed over without a re-run, as before.
    const plain = acmeQueue();
    plain.github.actionsRuns.set("head-5", ["failure"]);
    await plain.run([plain.candidate(5, { checks: "FAILURE" })]);
    expect(reruns(plain)).toEqual([]);
    expect(waits(plain)).toEqual([["card-5", { reason: "checks_failed" }, expect.any(String)]]);
  });

  it("waits for a failed check's workflow runs to complete before re-running them", async () => {
    const queue = acmeQueue();
    queue.github.queue.failedChecks.set("head-5", [{ id: 11, name: "check" }]);
    queue.github.actionsRuns.set("head-5", ["failure", null]);

    await queue.run([queue.candidate(5, { checks: "FAILURE" })], undefined, true);

    expect(reruns(queue)).toEqual([]);
    // Only the first sight of the unfinished run is recorded, with no notice.
    expect(waits(queue)).toEqual([
      ["card-5", { reason: "checks_pending", headCommit: "head-5" }, undefined],
    ]);
  });

  it("names the failed checks on the card when GitHub refuses the re-run", async () => {
    const queue = acmeQueue();
    const failing = queue.candidate(5, { checks: "FAILURE" });
    queue.github.queue.failedChecks.set("head-5", [{ id: 11, name: "check" }]);
    queue.github.actionsRuns.set("head-5", ["failure"]);
    queue.github.queue.failRerun = true;

    await queue.run([failing], undefined, true);

    expect(queue.warn).not.toHaveBeenCalled();
    expect(waits(queue)).toEqual([
      [
        "card-5",
        { reason: "checks_failed" },
        expect.stringContaining(
          "Failed: [check](https://github.com/acme/app/runs/11). Workboard could not re-run them:",
        ),
      ],
    ]);
  });

  it("passes over a conflicting PR to merge the next one, where rung c alone holds the queue", async () => {
    for (const mergeAccepted of [true, undefined] as const) {
      const queue = acmeQueue();
      const conflicting = queue.candidate(9, { publishedAt: 0 });
      queue.github.conflictingPulls.add("https://github.com/acme/app/pull/9");
      const next = queue.candidate(8, { publishedAt: 1 });

      await queue.run([conflicting, next], undefined, mergeAccepted);

      expect(queue.github.merges.map((merge) => merge.url)).toEqual(
        mergeAccepted ? ["https://github.com/acme/app/pull/8"] : [],
      );
      // The PR state sync reopens it for a merge round; no notice comes first.
      expect(waits(queue)).toEqual([]);
    }
  });

  it("tells the operator about a conflict the sync already reopened once", async () => {
    const queue = acmeQueue();
    const conflicting = queue.candidate(9, { conflictReworkAt: 1 });
    queue.github.conflictingPulls.add("https://github.com/acme/app/pull/9");

    await queue.run([conflicting], undefined, true);

    expect(waits(queue)).toEqual([
      ["card-9", { reason: "conflict" }, expect.stringContaining("move the card to todo")],
    ]);
  });

  it("merges a delegate's accept only after an accept verdict and a passed verification", async () => {
    const verifier = { agentId: "verifier", model: "openai/gpt-5.5" };
    const delegate = "agent:chef" as const;
    const unverified = [
      [
        { verdict: "rework" as const, decidedBy: undefined },
        "the board automation's verdict was rework",
      ],
      [
        { verdict: "missed" as const, decidedBy: undefined },
        "the board automation posted no verdict",
      ],
      [{ decidedBy: undefined }, "the round has no verification"],
      [
        { decidedBy: undefined, verification: { verdict: "error" as const } },
        "the round's verification did not pass (error)",
      ],
    ] as const;
    for (const [round, why] of unverified) {
      const queue = acmeQueue();
      await queue.run([queue.candidate(5, { round, delegate })], undefined, true, verifier);
      expect(queue.github.merges).toEqual([]);
      expect(waits(queue)).toEqual([
        [
          "card-5",
          { reason: "operator_merge" },
          expect.stringMatching(
            new RegExp(`needs the operator's merge.*${why.replace(/[()]/g, "\\$&")}`),
          ),
        ],
      ]);
    }

    const passed = acmeQueue();
    await passed.run(
      [
        passed.candidate(5, {
          round: { decidedBy: undefined, verification: { verdict: "pass" } },
          delegate,
        }),
      ],
      undefined,
      true,
      verifier,
    );
    expect(passed.github.merges.map((merge) => merge.url)).toEqual([
      "https://github.com/acme/app/pull/5",
    ]);

    // A verification the round recorded counts after the verifier left the board.
    const removed = acmeQueue();
    await removed.run(
      [
        removed.candidate(5, {
          round: { decidedBy: undefined, verification: { verdict: "fail" } },
          delegate,
        }),
      ],
      undefined,
      true,
    );
    expect(removed.github.merges).toEqual([]);
    expect(waits(removed)).toEqual([
      [
        "card-5",
        { reason: "operator_merge" },
        expect.stringContaining("the round's verification did not pass (fail)"),
      ],
    ]);

    // An agent's own accept below rung c, and an accept by a delegate the board no longer names, never merge here.
    for (const options of [
      { round: { rung: "b" as const } },
      { round: { decidedBy: undefined }, delegate: "agent:former" as const },
    ]) {
      const queue = acmeQueue();
      await queue.run([queue.candidate(5, options)], undefined, true, verifier);
      expect(queue.github.merges).toEqual([]);
      expect(waits(queue)).toEqual([]);
    }

    // The operator's own accept merges whatever the automation said.
    const own = acmeQueue();
    await own.run(
      [own.candidate(5, { round: { verdict: "rework", decidedBy: undefined } })],
      undefined,
      true,
      verifier,
    );
    expect(own.github.merges.map((merge) => merge.url)).toEqual([
      "https://github.com/acme/app/pull/5",
    ]);
  });
});

describe("runAutoMergeQueue held paths", () => {
  const held = ["server/webapp/", "infra/deploy.yml", "migrations"];

  it("holds a PR that touches a held file, directory, rename side, or deletion, and merges the control", async () => {
    const queue = acmeQueue();
    const touching = {
      file: [{ filename: "infra/deploy.yml" }],
      directory: [{ filename: "server/webapp/x.py" }],
      bareDirectory: [{ filename: "migrations/0002_add.sql" }],
      renameSource: [{ filename: "docs/moved.md", previous_filename: "migrations/0001.sql" }],
      renameTarget: [{ filename: "server/webapp/new.py", previous_filename: "docs/old.md" }],
      deletion: [{ filename: "infra/deploy.yml" }],
    };
    const cards = Object.entries(touching).map(([name, files], index) => {
      const card = queue.candidate(index + 1, { publishedAt: index });
      queue.github.queue.pullFiles.set(`https://github.com/acme/app/pull/${index + 1}`, files);
      return { name, card };
    });
    const control = queue.candidate(50, { publishedAt: 50 });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/50", [
      { filename: "server/webapp2/x.py" },
      { filename: "infra/deploy.yml.bak" },
      { filename: "migrations2/0001.sql" },
      { filename: "docs/migrations" },
    ]);

    await queue.run([...cards.map((entry) => entry.card), control], held);

    expect(queue.github.merges.map((merge) => merge.url)).toEqual([
      "https://github.com/acme/app/pull/50",
    ]);
    const waits = queue.store.setAutoMergeWait.mock.calls.map(([id, input]) => [id, input.wait]);
    expect(waits).toEqual([
      ["card-1", { reason: "held_path", headCommit: "head-1", paths: ["infra/deploy.yml"] }],
      ["card-2", { reason: "held_path", headCommit: "head-2", paths: ["server/webapp/x.py"] }],
      ["card-3", { reason: "held_path", headCommit: "head-3", paths: ["migrations/0002_add.sql"] }],
      ["card-4", { reason: "held_path", headCommit: "head-4", paths: ["migrations/0001.sql"] }],
      ["card-5", { reason: "held_path", headCommit: "head-5", paths: ["server/webapp/new.py"] }],
      ["card-6", { reason: "held_path", headCommit: "head-6", paths: ["infra/deploy.yml"] }],
    ]);
    expect(queue.store.setAutoMergeWait.mock.calls[0]?.[1].notice).toContain(
      "touches a held path (`infra/deploy.yml`)",
    );
    expect(queue.warn).not.toHaveBeenCalled();
  });

  it("reads every page of a long file list, and holds without a record when the list fails or comes back short", async () => {
    const queue = acmeQueue();
    const paged = queue.candidate(1, { publishedAt: 0 });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/1", [
      ...Array.from({ length: 30 }, (_, index) => ({ filename: `docs/page-one-${index}.md` })),
      { filename: "server/webapp/late.py" },
    ]);
    const failing = queue.candidate(2, { publishedAt: 1 });
    const short = queue.candidate(3, { publishedAt: 2 });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/3", [
      { filename: "docs/a.md" },
    ]);
    queue.github.queue.pullChangedFiles.set("https://github.com/acme/app/pull/3", 2);

    queue.github.queue.failFiles = true;
    await queue.run([failing], held);
    queue.github.queue.failFiles = false;
    await queue.run([paged, short], held);

    expect(queue.github.merges).toEqual([]);
    expect(queue.store.setAutoMergeWait.mock.calls.map(([id, input]) => [id, input.wait])).toEqual([
      ["card-1", { reason: "held_path", headCommit: "head-1", paths: ["server/webapp/late.py"] }],
    ]);
    expect(queue.warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringMatching(/holds card-2: GitHub GET .*pulls\/2\/files.* returned 500/),
      expect.stringMatching(/holds card-3: GitHub listed 1 of the PR's 2 changed files/),
    ]);
  });

  it("holds without a record when a listed file has no name or a rename lacks its old name", async () => {
    const queue = acmeQueue();
    const nameless = queue.candidate(1, { publishedAt: 0 });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/1", [
      { filename: "docs/a.md" },
      {} as { filename: string },
    ]);
    const rename = queue.candidate(2, { publishedAt: 1 });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/2", [
      { filename: "docs/b.md", status: "renamed" } as { filename: string },
    ]);

    await queue.run([nameless, rename], held);

    expect(queue.github.merges).toEqual([]);
    expect(queue.store.setAutoMergeWait).not.toHaveBeenCalled();
    expect(queue.warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringMatching(/holds card-1: GitHub listed a file without a name/),
      expect.stringMatching(
        /holds card-2: GitHub listed docs\/b.md as renamed without its old name/,
      ),
    ]);
  });

  it("keeps a held PR held without another read, and reads a new accepted head again", async () => {
    const queue = acmeQueue();
    const wait = { reason: "held_path", headCommit: "head-1", since: 0 } as const;
    const same = queue.candidate(1, { wait: { ...wait, paths: ["infra/deploy.yml"] } });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/1", [
      { filename: "infra/deploy.yml" },
    ]);
    await queue.run([same], held);
    expect(queue.fileReads()).toBe(0);
    expect(queue.github.merges).toEqual([]);
    expect(queue.store.setAutoMergeWait).not.toHaveBeenCalled();

    const rework = queue.candidate(2, {
      wait: { ...wait, headCommit: "head-1-before-rework", paths: ["infra/deploy.yml"] },
    });
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/2", [
      { filename: "docs/only.md" },
    ]);
    await queue.run([rework], held);
    expect(queue.fileReads()).toBe(1);
    expect(queue.github.merges.map((merge) => merge.url)).toEqual([
      "https://github.com/acme/app/pull/2",
    ]);
  });

  it("never reads files on a board without held paths", async () => {
    const queue = acmeQueue();
    const card = queue.candidate(1);
    queue.github.queue.pullFiles.set("https://github.com/acme/app/pull/1", [
      { filename: "infra/deploy.yml" },
    ]);

    await queue.run([card]);

    expect(queue.fileReads()).toBe(0);
    expect(queue.github.merges).toHaveLength(1);
  });
});

describe("rung c auto-merge held paths", () => {
  it("parks the accepted PR for the operator until the PR state sync sees it merged by hand", async () => {
    const ticket = await acceptedTicket("c");
    await ticket.store.upsertBoard({
      id: "default",
      orchestration: { heldPaths: ["./docs//"] },
    });
    ticket.github.queue.pullChecks.set(PR, "SUCCESS");
    ticket.github.queue.pullFiles.set(PR, [{ filename: "docs/guide.md" }]);

    await ticket.syncPass();
    await ticket.syncPass();

    expect(ticket.github.merges).toEqual([]);
    expect(ticket.warn).not.toHaveBeenCalled();
    expect((await ticket.handoff())?.pullRequest).toEqual({
      state: "open",
      checkedAt: expect.any(Number),
      autoMergeWait: {
        reason: "held_path",
        since: expect.any(Number),
        headCommit: ticket.accepted,
        paths: ["docs/guide.md"],
      },
    });
    const notices = (await ticket.store.get(ticket.card.id))?.metadata?.comments?.filter(
      (comment) => comment.body.startsWith("**Auto-merge waits:**"),
    );
    expect(notices).toHaveLength(1);
    expect(notices?.[0]?.body).toContain("`docs/guide.md`");
    const card = expectDefined(await ticket.store.get(ticket.card.id), "card");
    const boards = (await ticket.store.listBoards()).boards;
    expect(
      projectWorkboardOverview([redactOperatorCard(card, false)], boards, "default", ticket.now())
        .needsYou,
    ).toEqual([
      expect.objectContaining({
        cardId: card.id,
        reason: "held_path",
        heldPaths: ["docs/guide.md"],
        pullRequestUrl: PR,
      }),
    ]);

    // The operator merges on GitHub; the next sync records it as a hand merge.
    ticket.github.openPulls.splice(ticket.github.openPulls.indexOf(PR), 1);
    ticket.github.closedPulls.unshift({ html_url: PR, sha: "b".repeat(40), merged: true });
    await ticket.syncPass();
    const pullRequest = (await ticket.handoff())?.pullRequest;
    expect(pullRequest).toMatchObject({ state: "merged", mergeCommit: "b".repeat(40) });
    expect(pullRequest).not.toHaveProperty("autoMerged");
    expect(pullRequest).not.toHaveProperty("autoMergeWait");
    expect(ticket.github.merges).toEqual([]);
  });
});

describe("held PR buttons in the board feed", () => {
  it("merges a held PR on the operator's Discord approval and refuses anyone else or a stale head", async () => {
    const ticket = await acceptedTicket("c");
    await ticket.store.upsertBoard({
      id: "default",
      orchestration: {
        heldPaths: ["docs/"],
        feed: { channel: "discord", to: "chan-1", operatorId: "op-1" },
      },
    });
    // The card's thread was opened while the card was active.
    const rows = new Map<string, WorkboardCardFeed>([
      [
        ticket.card.id,
        {
          threadId: "thread-1",
          seen: collectFeedFacts(expectDefined(await ticket.store.get(ticket.card.id), "card")),
        },
      ],
    ]);
    const sendText = vi.fn<SendText>(async () => ({ channel: "discord", messageId: "m" }));
    const sendPayload = vi.fn<SendPayload>(async () => ({ channel: "discord", messageId: "m" }));
    const feed = createWorkboardFeedService({
      store: ticket.store,
      openState: () => ({
        entries: async () =>
          [...rows].map(([key, value]) => ({ key, value: structuredClone(value), createdAt: 0 })),
        register: async (key, value) => {
          rows.set(key, structuredClone(value));
        },
      }),
      channel: {
        outbound: {
          loadAdapter: vi.fn<LoadAdapter>(async () => ({
            deliveryMode: "direct",
            sendText,
            sendPayload,
            renderPresentation: ({ payload, presentation }) => ({
              ...payload,
              channelData: { discord: { presentation } },
            }),
          })),
          keepTyping: vi.fn(async () => {}),
        },
        bindings: { bindOwned: vi.fn(), archiveOwned: vi.fn() },
      },
      github: ticket.github.access,
      config: () => ({}),
      now: ticket.now,
    });
    ticket.github.queue.pullChecks.set(PR, "SUCCESS");
    ticket.github.queue.pullFiles.set(PR, [{ filename: "docs/guide.md" }]);
    await ticket.syncPass();
    await feed.sync();

    const [held] = sendPayload.mock.calls.map(([ctx]) => ctx);
    expect(held).toMatchObject({
      to: "chan-1",
      threadId: "thread-1",
      payload: { text: "The PR waits for the operator's merge: it touches docs/guide.md" },
    });
    const rendered = held?.payload.channelData?.discord as {
      presentation: {
        blocks: Array<{ buttons: Array<{ label: string; action: { value: string } }> }>;
      };
    };
    const value = (label: string) =>
      expectDefined(
        rendered.presentation.blocks[0]?.buttons.find((button) => button.label === label),
        label,
      ).action.value;
    expect(value("Approve merge")).toBe(
      `workboard-held:approve:${ticket.card.id}:${ticket.accepted}`,
    );
    const press = async (senderId: string, data: string) => {
      const reply = vi.fn(async (_params: { text: string; ephemeral?: boolean }) => {});
      const result = await feed.press({
        senderId,
        interaction: { payload: data.slice("workboard-held:".length) },
        respond: { reply },
      });
      expect(result).toEqual({ handled: true });
      return reply.mock.calls.map(([params]) => params);
    };
    const comments = async () =>
      (await ticket.store.get(ticket.card.id))?.metadata?.comments?.map((c) => [c.source, c.body]);
    const before = await comments();

    expect(await press("someone", value("Approve merge"))).toEqual([
      { text: "Only this board's operator can press these buttons.", ephemeral: true },
    ]);
    expect(await comments()).toEqual(before);

    expect(await press("op-1", value("Keep holding"))).toEqual([
      {
        text: "Kept holding: the PR stays open. Merge it on GitHub, or press Approve merge, when it is ready.",
        ephemeral: false,
      },
    ]);
    expect((await comments())?.at(-1)).toEqual([
      "operator",
      `Kept holding the PR at ${ticket.accepted.slice(0, 7)} from Discord.`,
    ]);

    // A button for another head, and a push GitHub sees before the card does.
    const stale = `workboard-held:approve:${ticket.card.id}:${"e".repeat(40)}`;
    expect((await press("op-1", stale))[0]?.text).toBe(
      "Not merged: the PR's head changed since this post. The hold stays in place: use the newest hold post in this thread, or merge it on GitHub.",
    );
    ticket.github.queue.pullHeads.set(PR, "f".repeat(40));
    expect((await press("op-1", value("Approve merge")))[0]?.text).toBe(
      "Not merged: the merge failed (GitHub PUT /repos/acme/app/pulls/7/merge returned 409: Head branch was modified). The hold stays in place; check the PR on GitHub, then press again or merge it there.",
    );
    expect(ticket.github.merges).toEqual([]);
    expect((await ticket.handoff())?.pullRequest?.autoMergeWait?.reason).toBe("held_path");

    ticket.github.queue.pullHeads.set(PR, ticket.accepted);
    const merged = await press("op-1", value("Approve merge"));
    const merge = expectDefined(ticket.github.merges[0], "merge");
    expect(merged).toEqual([
      {
        text: `Merged as ${merge.sha.slice(0, 7)}. The regression watch follows it for 7 days.`,
        ephemeral: false,
      },
    ]);
    expect(
      ticket.github.requests.findLast((request) => request.url.endsWith("/pulls/7/merge")),
    ).toMatchObject({
      method: "PUT",
      auth: "Bearer token-app",
      body: { merge_method: "merge", sha: ticket.accepted },
    });
    // An operator merge, like one on GitHub: no auto-merge marker.
    expect((await ticket.handoff())?.pullRequest).toEqual({
      state: "merged",
      checkedAt: expect.any(Number),
      mergedAt: expect.any(Number),
      mergeCommit: merge.sha,
    });
    const notice = `**Merged** the held PR as ${merge.sha.slice(0, 7)} on the operator's approval. The regression watch follows it for 7 days.`;
    expect((await comments())?.slice(-2)).toEqual([
      [undefined, notice],
      ["operator", `Approved the held PR merge at ${ticket.accepted.slice(0, 7)} from Discord.`],
    ]);

    expect((await press("op-1", value("Approve merge")))[0]?.text).toBe(
      "Not merged: the PR is merged, so there is nothing to merge.",
    );
    expect(ticket.github.merges).toHaveLength(1);

    // The thread gets the merge and the notice; the operator's own comments are not echoed.
    sendText.mockClear();
    await feed.sync();
    expect(sendText.mock.calls.map(([ctx]) => ctx.text)).toEqual([`PR merged: ${PR}`, notice]);
    await feed.stop();
  });
});

/**
 * Answers Workboard's merge approvals through the ticket's Gateway; each
 * waits for `answer`, and `lose` fails the oldest, as a Gateway restart does.
 */
function mergeApprovals(gateway: {
  respond: ReturnType<typeof createLocalNodeGateway>["respond"];
}) {
  const requests: Array<Record<string, unknown> | undefined> = [];
  const pending: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const fallback = expectDefined(gateway.respond.getMockImplementation(), "gateway");
  gateway.respond.mockImplementation((method, params) => {
    if (method !== "plugin.approval.request") {
      return fallback(method, params);
    }
    requests.push(params);
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
    });
  });
  return {
    requests,
    answer: (decision: string | null) =>
      pending.shift()?.resolve({ id: `plugin:${requests.length}`, decision }),
    lose: () => pending.shift()?.reject(new Error("gateway closed")),
  };
}

describe("checks GitHub refused for billing", () => {
  const BILLING = { id: 21, name: "check", billing: true } as const;
  const REFUSED = "**Auto-merge waits:** GitHub refused to run checks";

  /** A rung c ticket held for approval: its own checks refused, or `base` refused with its own green. */
  async function refusedTicket(on: "pull" | "base" = "pull") {
    const ticket = await acceptedTicket("c");
    const approvals = mergeApprovals(ticket.gateway);
    if (on === "pull") {
      ticket.github.queue.pullChecks.set(PR, "FAILURE");
      ticket.github.queue.failedChecks.set(ticket.accepted, [BILLING]);
    } else {
      ticket.github.queue.pullChecks.set(PR, "SUCCESS");
      ticket.github.queue.baseChecks = "FAILURE";
      ticket.github.queue.failedChecks.set(ticket.github.queue.baseHead, [BILLING]);
    }
    await ticket.syncPass();
    const comments = async () =>
      (await ticket.store.get(ticket.card.id))?.metadata?.comments?.map((c) => c.body) ?? [];
    const approvedComment = async (text: string) => {
      approvals.answer("allow-once");
      await vi.waitFor(async () =>
        expect((await comments()).at(-1)).toContain(
          `the operator approved the merge without CI, but it was not merged: ${text}`,
        ),
      );
      expect(ticket.github.merges).toEqual([]);
    };
    return { ...ticket, approvals, comments, approvedComment };
  }

  it("holds the PR, asks the operator once per head, and merges it on approval", async () => {
    const ticket = await refusedTicket();
    await ticket.syncPass();

    expect(ticket.github.merges).toEqual([]);
    expect((await ticket.handoff())?.pullRequest?.autoMergeWait).toEqual({
      reason: "checks_billing",
      headCommit: ticket.accepted,
      since: expect.any(Number),
    });
    expect((await ticket.comments()).filter((body) => body.startsWith(REFUSED))).toHaveLength(1);
    expect(ticket.approvals.requests).toEqual([
      expect.objectContaining({
        pluginId: "workboard",
        title: "Merge acme/app#7 without CI?",
        allowedDecisions: ["allow-once", "deny"],
      }),
    ]);

    ticket.approvals.answer("allow-once");
    await vi.waitFor(async () =>
      expect((await ticket.handoff())?.pullRequest?.state).toBe("merged"),
    );
    const merge = expectDefined(ticket.github.merges[0], "merge");
    expect(
      ticket.github.requests.findLast((request) => request.url.endsWith("/pulls/7/merge")),
    ).toMatchObject({ method: "PUT", body: { merge_method: "merge", sha: ticket.accepted } });
    // The operator's merge, like one on GitHub.
    expect((await ticket.handoff())?.pullRequest).not.toHaveProperty("autoMerged");
    expect((await ticket.comments()).at(-1)).toContain(
      `**Merged** the held PR as ${merge.sha.slice(0, 7)} on the operator's approval.`,
    );
    expect(ticket.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["deny", "denied", "the operator denied the merge without CI"],
    [null, "expired", "the operator did not answer the merge approval in time"],
  ] as const)(
    "records the answer %s and keeps the PR held without asking again",
    async (decision, answer, outcome) => {
      const ticket = await refusedTicket();
      ticket.approvals.answer(decision);
      await vi.waitFor(async () => expect((await ticket.comments()).at(-1)).toContain(outcome));
      await ticket.syncPass();

      expect(ticket.github.merges).toEqual([]);
      expect((await ticket.handoff())?.pullRequest?.autoMergeWait).toMatchObject({
        reason: "checks_billing",
        answer,
      });
      expect((await ticket.comments()).at(-1)).toContain("or re-run its checks once");
      expect(ticket.approvals.requests).toHaveLength(1);
    },
  );

  it("asks again when the question was lost before an answer", async () => {
    const ticket = await refusedTicket();
    ticket.approvals.lose();
    await vi.waitFor(() =>
      expect(ticket.warn).toHaveBeenCalledWith(expect.stringContaining("gateway closed")),
    );
    await ticket.syncPass();
    expect(ticket.approvals.requests).toHaveLength(2);
    // An open question is not asked twice.
    await ticket.syncPass();
    expect(ticket.approvals.requests).toHaveLength(2);
  });

  it("does not ask again when the answer landed after the pass read the cards", async () => {
    const ticket = await refusedTicket();
    const stale = expectDefined(await ticket.store.get(ticket.card.id), "card");
    ticket.approvals.answer("deny");
    await vi.waitFor(async () =>
      expect((await ticket.comments()).at(-1)).toContain("the operator denied"),
    );
    const approveMerge = vi.fn(async () => "approved" as const);
    await runAutoMergeQueue({
      store: ticket.store,
      github: ticket.github.access,
      cards: [stale],
      boards: [{ id: "default", orchestration: {} }],
      approveMerge,
      now: ticket.now,
      warn: ticket.warn,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(approveMerge).not.toHaveBeenCalled();
    expect(ticket.github.merges).toEqual([]);
    expect((await ticket.handoff())?.pullRequest?.autoMergeWait).toMatchObject({
      answer: "denied",
    });
  });

  it("refuses an approved merge once a check failed for real at the held head", async () => {
    const ticket = await refusedTicket();
    ticket.github.queue.statuses.set(ticket.accepted, [{ context: "lint", state: "FAILURE" }]);
    await ticket.approvedComment("the PR's checks failed for real since the hold (`lint`).");
  });

  it("refuses an approved merge while checks run again", async () => {
    const ticket = await refusedTicket();
    ticket.github.queue.failedChecks.set(ticket.accepted, [
      BILLING,
      { id: 23, name: "build", conclusion: null },
    ]);
    await ticket.approvedComment("the PR's checks are running again since the hold");
  });

  it("refuses an approved merge once the base branch turned red for real", async () => {
    const ticket = await refusedTicket();
    ticket.github.queue.baseChecks = "FAILURE";
    ticket.github.queue.failedChecks.set(ticket.github.queue.baseHead, [{ id: 24, name: "test" }]);
    await ticket.approvedComment(
      "the base branch's checks failed for real since the hold ([test](https://github.com/acme/app/runs/24)).",
    );
  });

  it("merges a green PR held only for the base branch's refused checks on approval", async () => {
    const ticket = await refusedTicket("base");
    expect(ticket.approvals.requests).toEqual([
      expect.objectContaining({
        description: expect.stringContaining("GitHub refused to run the base branch's checks"),
      }),
    ]);
    ticket.approvals.answer("allow-once");
    await vi.waitFor(async () =>
      expect((await ticket.handoff())?.pullRequest?.state).toBe("merged"),
    );
  });

  it("tells the operator a re-run of the PR does not release a base branch hold", async () => {
    const ticket = await refusedTicket("base");
    ticket.approvals.answer(null);
    await vi.waitFor(async () =>
      expect((await ticket.comments()).at(-1)).toContain(
        "re-running this PR's checks does not release it.",
      ),
    );
  });

  it.each([
    ["a failed commit status", [BILLING], [{ context: "ci/lint", state: "FAILURE" }]],
    ["a refusal annotation on a job that ran steps", [{ ...BILLING, steps: 2 }], []],
    ["a refusal annotation on another app's check", [{ ...BILLING, app: "vercel" }], []],
    ["a refused job and a real failure", [BILLING, { id: 22, name: "lint" }], []],
    [
      "a job GitHub asks to approve",
      [BILLING, { id: 25, name: "deploy", conclusion: "action_required" }],
      [],
    ],
  ])("passes over %s as a real failure without asking", async (_, runs, statuses) => {
    const queue = acmeQueue();
    queue.github.queue.failedChecks.set("head-5", runs);
    queue.github.queue.statuses.set("head-5", statuses);
    await queue.run([queue.candidate(5, { checks: "FAILURE" })]);
    expect(queue.store.setAutoMergeWait.mock.calls.map(([id, input]) => [id, input.wait])).toEqual([
      ["card-5", { reason: "checks_failed" }],
    ]);
  });

  it("does not halt the queue on a base branch red only from refused jobs, and holds the oldest green PR", async () => {
    const waits = (queue: ReturnType<typeof acmeQueue>) =>
      queue.store.setAutoMergeWait.mock.calls.map(([id, input]) => [id, input.wait]);
    const spent = acmeQueue();
    spent.github.queue.baseChecks = "FAILURE";
    spent.github.queue.failedChecks.set(spent.github.queue.baseHead, [BILLING]);
    await spent.run([spent.candidate(5), spent.candidate(6)]);
    expect(spent.github.merges).toEqual([]);
    expect(waits(spent)).toEqual([["card-5", { reason: "checks_billing", headCommit: "head-5" }]]);

    // Once the oldest was answered, the next one is held.
    const answered = acmeQueue();
    answered.github.queue.baseChecks = "FAILURE";
    answered.github.queue.failedChecks.set(answered.github.queue.baseHead, [BILLING]);
    await answered.run([
      answered.candidate(5, {
        wait: { reason: "checks_billing", headCommit: "head-5", answer: "denied", since: 0 },
      }),
      answered.candidate(6),
    ]);
    expect(waits(answered)).toEqual([
      ["card-6", { reason: "checks_billing", headCommit: "head-6" }],
    ]);

    const red = acmeQueue();
    red.github.queue.baseChecks = "FAILURE";
    red.github.queue.failedChecks.set(red.github.queue.baseHead, [
      BILLING,
      { id: 22, name: "lint" },
    ]);
    await red.run([red.candidate(5)]);
    expect(waits(red)).toEqual([["card-5", { reason: "base_red" }]]);
  });
});

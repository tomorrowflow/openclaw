// Workboard tests cover a project board's changelog: the facts an entry snapshots, its freshness, and the operator's edits.
import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardCard, WorkboardChangelogView } from "@openclaw/workboard-contract";
import { describe, expect, it } from "vitest";
import {
  changelogFreshness,
  lastChangelogMovement,
  projectChangelogFacts,
  projectChangelogView,
} from "./changelog.js";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { NODE_TARGET, publishedRounds } from "./node-ticket.test-support.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";
import { readPayload } from "./tools.test-support.js";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-04T12:00:00Z");
const PR = "https://github.com/acme/app/pull/7";

function mergedTicket(mergedAt: number): WorkboardCard {
  return {
    id: "card-7",
    title: "Retry uploads",
    status: "done",
    priority: "normal",
    labels: ["class:server-fix"],
    position: 0,
    createdAt: 0,
    updatedAt: 0,
    completedAt: mergedAt - DAY,
    metadata: {
      automation: {
        target: {
          ...NODE_TARGET,
          worktree: {
            path: "/wt/7",
            branch: "factory/7",
            baseCommit: "a",
            rework: { round: 1, pullRequestUrl: PR, acceptedAt: 0, outsideCommits: 0 },
            rounds: [
              { round: 0, decisions: [{ phase: "design", decision: "Poll first" }] },
              {
                round: 1,
                decisions: [{ phase: "design", decision: "Back off exponentially" }],
                changes: {
                  from: "a",
                  to: "b",
                  files: [],
                  totals: { files: 3, added: 40, deleted: 12 },
                },
              },
            ],
            handoff: {
              phase: "published",
              headCommit: "h",
              importedAt: 0,
              publishedAt: 0,
              pullRequestUrl: PR,
              pullRequest: { state: "merged", checkedAt: mergedAt, mergedAt, mergeCommit: "m" },
            },
          },
        },
      },
    },
    // The operator sent round 0 back despite the advisory accept; an agent accepted round 1.
    reviewDecisions: publishedRounds(
      [
        { round: 0, verdict: "accept", publishedAt: mergedAt - 2 * DAY },
        { round: 1, verdict: "accept", decidedBy: "agent", publishedAt: mergedAt - DAY },
      ],
      1,
    ),
  };
}

describe("changelog facts", () => {
  it("snapshots what moved inside the window and nothing outside it", () => {
    const mergedAt = NOW - DAY;
    const card = mergedTicket(mergedAt);
    const cards: WorkboardCard[] = [
      card,
      {
        ...card,
        id: "probe",
        metadata: {
          automation: {
            ...card.metadata?.automation,
            probe: { of: "card-7", arm: "baseline", createdAt: 0 },
          },
        },
      },
    ];
    const classRungs = {
      "server-fix": { rung: "b" as const, since: NOW - 2 * DAY },
      docs: { rung: "c" as const, since: NOW - 30 * DAY },
    };

    const facts = projectChangelogFacts(cards, classRungs, { start: NOW - 4 * DAY, end: NOW });

    expect(facts).toEqual({
      cards: [
        {
          cardId: "card-7",
          title: "Retry uploads",
          pullRequestUrl: PR,
          mergedAt,
          completedAt: mergedAt - DAY,
          changes: { files: 3, added: 40, deleted: 12 },
          finalVerdict: { verdict: "accept", decidedBy: "agent" },
          reworkRounds: 1,
          decisions: ["Back off exponentially"],
        },
      ],
      reworks: [{ cardId: "card-7", title: "Retry uploads", at: mergedAt - 2 * DAY }],
      rungChanges: [{ taskClass: "server-fix", rung: "b", since: NOW - 2 * DAY }],
    });
    // The window is open at its start: a merge exactly at the last entry's end belongs to that entry.
    expect(projectChangelogFacts(cards, classRungs, { start: mergedAt, end: NOW }).cards).toEqual(
      [],
    );
  });
});

describe("changelog merge windows", () => {
  /** GitHub merged it inside the first window; the sync recorded it a few minutes later. */
  function lateSyncedMerge() {
    const card = mergedTicket(NOW - 10 * DAY);
    const mergedAt = NOW - 5 * 60_000;
    const checkedAt = NOW + 5 * 60_000;
    const worktree = expectDefined(card.metadata?.automation?.target?.worktree, "worktree");
    const handoff = expectDefined(worktree.handoff, "handoff");
    if (handoff.phase !== "published") {
      throw new Error("expected a published handoff");
    }
    handoff.pullRequest = { state: "merged", checkedAt, mergedAt, mergeCommit: "m" };
    return { card: { ...card, completedAt: undefined }, mergedAt, checkedAt };
  }

  it("windows a merge on when it was recorded and reports GitHub's merge time", () => {
    const { card, mergedAt, checkedAt } = lateSyncedMerge();
    const first = { start: NOW - 2 * DAY, end: NOW };
    const second = { start: NOW, end: NOW + 2 * DAY };

    expect(projectChangelogFacts([card], undefined, first).cards).toEqual([]);
    expect(projectChangelogFacts([card], undefined, second).cards).toMatchObject([
      { cardId: "card-7", mergedAt },
    ]);
    expect(lastChangelogMovement([card])).toBe(checkedAt);
  });
});

describe("changelog view", () => {
  const entry = (
    confirmedHealth?: WorkboardChangelogView["entries"][number]["confirmedHealth"],
  ): WorkboardChangelogView["entries"][number] => ({
    id: "entry-1",
    boardId: "app",
    kind: "period",
    windowStart: NOW - 8 * DAY,
    windowEnd: NOW - 7 * DAY,
    createdAt: NOW - 7 * DAY,
    narrative: "n",
    proposedHealth: { level: "on_track", reason: "Steady." },
    facts: { cards: [], reworks: [], rungChanges: [] },
    ...(confirmedHealth ? { confirmedHealth } : {}),
  });
  const confirmed = { level: "on_track", confirmedAt: NOW - 8 * DAY } as const;

  it("keeps an unconfirmed newest entry confirmable at the confirmed level", () => {
    const view = projectChangelogView([entry()], confirmed, NOW - DAY, NOW);

    expect(view.health.proposal).toEqual({
      level: "on_track",
      reason: "Steady.",
      entryId: "entry-1",
      differs: false,
    });
    expect(view.health.freshness).toBe("very_stale");
  });

  it("flags a proposal that differs and offers none once the newest entry is confirmed", () => {
    const differing = {
      ...entry(),
      proposedHealth: { level: "blocked" as const, reason: "CI down." },
    };

    expect(
      projectChangelogView([differing], confirmed, undefined, NOW).health.proposal,
    ).toMatchObject({ differs: true });
    const done = entry({ level: "on_track", confirmedAt: NOW });
    expect(projectChangelogView([done], done.confirmedHealth, undefined, NOW).health.proposal).toBe(
      undefined,
    );
  });
});

describe("changelog freshness", () => {
  it.each([
    ["no entry", {}, "none"],
    ["nothing moved since an old entry", { windowEnd: NOW - 30 * DAY }, "fresh"],
    [
      "movement before the entry's end",
      { windowEnd: NOW - 30 * DAY, lastMovedAt: NOW - 31 * DAY },
      "fresh",
    ],
    ["movement after a recent entry", { windowEnd: NOW - DAY, lastMovedAt: NOW }, "fresh"],
    ["movement after a 3 day old entry", { windowEnd: NOW - 3 * DAY, lastMovedAt: NOW }, "stale"],
    [
      "work since a confirmation older than 7 days",
      { windowEnd: NOW - DAY, confirmedAt: NOW - 8 * DAY, lastMovedAt: NOW - 2 * DAY },
      "very_stale",
    ],
    [
      "an old confirmation with no work since",
      { windowEnd: NOW - 8 * DAY, confirmedAt: NOW - 8 * DAY, lastMovedAt: NOW - 9 * DAY },
      "fresh",
    ],
  ] as const)("%s reads %s", (_name, input, expected) => {
    expect(changelogFreshness({ now: NOW, ...input })).toBe(expected);
  });
});

describe("changelog store", () => {
  async function projectBoard() {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "app", orchestration: { defaultTarget: NODE_TARGET } });
    return store;
  }
  const health = { level: "on_track", reason: "Nothing blocks the release." } as const;

  it("writes a baseline, then period entries that hold only their window's facts", async () => {
    const store = await projectBoard();
    await store.create({ title: "Before", boardId: "app", status: "done", completedAt: NOW });

    const baseline = await store.writeChangelogEntry(
      { boardId: "app", narrative: "Where the board stands.", proposedHealth: health },
      NOW + 1,
    );
    expect(baseline).toMatchObject({
      kind: "baseline",
      windowEnd: NOW + 1,
      facts: { cards: [], reworks: [], rungChanges: [] },
    });
    await expect(
      store.writeChangelogEntry(
        { boardId: "app", narrative: "Again.", proposedHealth: health },
        NOW + 2,
      ),
    ).rejects.toThrow("Nothing moved on board app");

    await store.create({ title: "After", boardId: "app", status: "done", completedAt: NOW + DAY });
    expect(await store.prepareChangelogEntry("app", NOW + 2 * DAY)).toMatchObject({
      needsBaseline: false,
      lastEntry: { id: baseline.id },
      window: { start: NOW + 1, end: NOW + 2 * DAY },
      facts: { cards: [{ title: "After" }] },
    });
    const period = await store.writeChangelogEntry(
      { boardId: "app", narrative: "After shipped.", proposedHealth: health },
      NOW + 2 * DAY,
    );
    expect(period.kind).toBe("period");
    expect(period.facts.cards.map((fact) => fact.title)).toEqual(["After"]);
    // The retry of that write finds its window already taken.
    await expect(
      store.writeChangelogEntry(
        { boardId: "app", narrative: "After shipped.", proposedHealth: health },
        NOW + 2 * DAY + 1,
      ),
    ).rejects.toThrow("Nothing moved on board app");
    const view = await store.changelog({ boardId: "app" }, NOW + 2 * DAY);
    expect(view.entries.map((entry) => entry.id)).toEqual([period.id, baseline.id]);
  });

  it("keeps a changelog for project boards only and drops it with the board", async () => {
    const store = await projectBoard();
    await store.upsertBoard({ id: "notes" });
    await expect(
      store.writeChangelogEntry({ boardId: "notes", narrative: "x", proposedHealth: health }),
    ).rejects.toThrow("not a project board");

    await store.writeChangelogEntry({
      boardId: "app",
      narrative: "Start.",
      proposedHealth: health,
    });
    await store.deleteBoard("app");
    await store.upsertBoard({ id: "app", orchestration: { defaultTarget: NODE_TARGET } });

    expect(await store.changelog({ boardId: "app" })).toEqual({
      entries: [],
      health: { freshness: "none" },
    });
  });

  it("validates a write at the tool and reports what the next entry would cover", async () => {
    const store = await projectBoard();
    const tools = new Map(createWorkboardTools({ store }).map((tool) => [tool.name, tool]));
    const changelog = expectDefined(tools.get("workboard_changelog"), "workboard_changelog tool");
    const write = {
      action: "write",
      boardId: "app",
      narrative: "Start.",
      proposedHealth: "at_risk",
      healthReason: "The verifier node is offline.",
    };

    expect(
      readPayload(await changelog.execute("prepare", { action: "prepare", boardId: "app" })),
    ).toMatchObject({ board: { id: "app" }, needsBaseline: true });
    await expect(changelog.execute("level", { ...write, proposedHealth: "great" })).rejects.toThrow(
      "Invalid option",
    );
    await expect(changelog.execute("narrative", { ...write, narrative: "  " })).rejects.toThrow(
      "narrative is required.",
    );

    expect(readPayload(await changelog.execute("write", write))).toMatchObject({
      entry: {
        kind: "baseline",
        proposedHealth: { level: "at_risk", reason: "The verifier node is offline." },
      },
    });
  });

  it("lets a write-scope operator review, edit, and confirm the health", async () => {
    const store = await projectBoard();
    const entry = await store.writeChangelogEntry({
      boardId: "app",
      narrative: "Start.",
      proposedHealth: health,
    });
    const { api, methods, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api, store });
    const list = async (): Promise<WorkboardChangelogView> =>
      (await invoke("workboard.changelog.list", { boardId: "app" })).mock.calls[0]?.[1];

    expect(methods.get("workboard.changelog.list")?.opts).toEqual({ scope: "operator.read" });
    expect(methods.get("workboard.changelog.update")?.opts).toEqual({ scope: "operator.write" });
    expect((await list()).health).toEqual({
      proposal: { ...health, entryId: entry.id, differs: true },
      freshness: "fresh",
    });

    await invoke("workboard.changelog.update", { id: entry.id, narrative: "Start, corrected." });
    const edited = expectDefined((await list()).entries[0], "edited entry");
    expect(edited.narrative).toBe("Start, corrected.");
    expect(edited.reviewedAt).toEqual(expect.any(Number));
    expect(edited.confirmedHealth).toBeUndefined();

    await invoke("workboard.changelog.update", {
      id: entry.id,
      confirmHealth: { level: "at_risk", reason: "Waiting on a node." },
    });
    expect((await list()).health).toEqual({
      confirmed: {
        level: "at_risk",
        reason: "Waiting on a node.",
        confirmedAt: expect.any(Number),
      },
      freshness: "fresh",
    });
  });
});

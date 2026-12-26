import { expectDefined } from "@openclaw/normalization-core";
// Workboard tests cover the trust KPI projection's weekly buckets and class grouping.
import type { WorkboardCard, WorkboardNodeWorktree } from "@openclaw/workboard-contract";
import { describe, expect, it } from "vitest";
import { NODE_TARGET, publishedRounds } from "./node-ticket.test-support.js";
import type { PublishedReviewRound } from "./review-decisions.js";
import { projectWorkboardTrust } from "./trust-kpis.js";

const HOUR = 60 * 60 * 1000;
// Monday 2026-10-05 00:00 UTC.
const MONDAY = Date.UTC(2026, 9, 5);

function ticket(
  id: string,
  params: {
    createdAt: number;
    labels?: string[];
    worktree?: Partial<WorkboardNodeWorktree> & { reviews?: PublishedReviewRound[] };
    blocked?: boolean;
  },
): WorkboardCard {
  const { reviews = [], ...worktree } = params.worktree ?? {};
  return {
    id,
    title: id,
    status: "done",
    priority: "normal",
    labels: params.labels ?? [],
    position: 0,
    createdAt: params.createdAt,
    updatedAt: params.createdAt,
    events: params.blocked
      ? [{ id: `${id}-blocked`, kind: "moved", at: params.createdAt, toStatus: "blocked" }]
      : [],
    metadata: {
      automation: {
        target: {
          ...NODE_TARGET,
          worktree: {
            path: `/wt/${id}`,
            branch: `factory/${id}`,
            baseCommit: "a",
            ...worktree,
          },
        },
      },
    },
    reviewDecisions: publishedRounds(reviews, worktree.rework?.round),
  };
}

function published(at: number) {
  return {
    handoff: {
      phase: "published" as const,
      headCommit: "b",
      importedAt: at,
      publishedAt: at,
      pullRequestUrl: "https://github.com/acme/app/pull/1",
    },
  };
}

describe("projectWorkboardTrust", () => {
  it("buckets acceptances into UTC Monday weeks with the median lead time", () => {
    const cards = [
      // Sunday night belongs to the week before.
      ticket("prev", { createdAt: MONDAY - 5 * HOUR, worktree: published(MONDAY - 1) }),
      ticket("a", { createdAt: MONDAY, worktree: published(MONDAY + 2 * HOUR) }),
      ticket("b", { createdAt: MONDAY, worktree: published(MONDAY + 4 * HOUR), blocked: true }),
      ticket("open", { createdAt: MONDAY }),
      { ...ticket("plain", { createdAt: MONDAY }), metadata: {} },
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY + 24 * HOUR);

    expect(trust.weeks).toHaveLength(8);
    expect(trust.weeks.at(-1)).toEqual({
      weekStart: MONDAY,
      accepted: 2,
      autonomous: 1,
      medianLeadTimeMs: 3 * HOUR,
    });
    expect(trust.weeks.at(-2)).toMatchObject({ accepted: 1, medianLeadTimeMs: 5 * HOUR - 1 });
    expect(trust.total).toMatchObject({ tickets: 4, accepted: 3, blocked: 1, firstPass: 2 });
  });

  it("reports the median review wait from import to publish per published round", () => {
    const round = (importedAt: number, publishedAt: number) => ({
      verdict: "missed" as const,
      importedAt,
      publishedAt,
    });
    const cards = [
      ticket("a", {
        createdAt: MONDAY,
        worktree: {
          ...published(MONDAY + 3 * HOUR),
          // Recorded before review times existed: no wait to report.
          reviews: [{ round: 0, verdict: "accept" }],
        },
      }),
      ticket("b", {
        createdAt: MONDAY,
        worktree: {
          ...published(MONDAY + 9 * HOUR),
          rework: {
            round: 1,
            pullRequestUrl: "https://github.com/acme/app/pull/2",
            acceptedAt: MONDAY + 3 * HOUR,
            outsideCommits: 0,
          },
          reviews: [
            { round: 0, ...round(MONDAY + HOUR, MONDAY + 3 * HOUR) },
            { round: 1, ...round(MONDAY + 3 * HOUR, MONDAY + 9 * HOUR) },
          ],
        },
      }),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY + 24 * HOUR);

    expect(trust.weeks.at(-1)).toMatchObject({ accepted: 2, medianReviewWaitMs: 4 * HOUR });
    expect(trust.weeks.at(-2)).not.toHaveProperty("medianReviewWaitMs");
  });

  it("counts smart-zone breaches and the weekly median turn-end context per measured run", () => {
    const run = (id: string, endedAt: number, contextTokens?: number) => ({
      id,
      status: "succeeded" as const,
      startedAt: endedAt - HOUR,
      endedAt,
      ...(contextTokens === undefined ? {} : { contextTokens }),
    });
    const card = ticket("a", { createdAt: MONDAY, labels: ["class:server-fix"] });
    card.metadata!.attempts = [
      run("r1", MONDAY + HOUR, 40_000),
      run("r2", MONDAY + 2 * HOUR, 151_000),
      run("r3", MONDAY + 3 * HOUR, 100_000),
      // Recorded before context was measured: neither measured nor a breach.
      run("r4", MONDAY + 4 * HOUR),
      run("old", MONDAY - HOUR, 20_000),
    ];

    const trust = projectWorkboardTrust([card], "app", MONDAY + 24 * HOUR);

    expect(trust.smartZoneTokens).toBe(150_000);
    expect(trust.total).toMatchObject({ attempts: 5, contextMeasured: 4, smartZoneBreaches: 1 });
    expect(trust.classes[0]).toMatchObject({ taskClass: "server-fix", smartZoneBreaches: 1 });
    expect(trust.weeks.at(-1)?.medianContextTokens).toBe(100_000);
    expect(trust.weeks.at(-2)?.medianContextTokens).toBe(20_000);
  });

  it("groups by class label and keeps rework out of clean acceptance", () => {
    const cards = [
      ticket("docs", { createdAt: MONDAY, labels: ["class:docs"], worktree: published(MONDAY) }),
      ticket("rework", {
        createdAt: MONDAY,
        labels: ["class:docs"],
        worktree: {
          ...published(MONDAY),
          rework: {
            round: 2,
            pullRequestUrl: "https://github.com/acme/app/pull/1",
            acceptedAt: MONDAY,
            outsideCommits: 1,
          },
        },
      }),
      ticket("dead", { createdAt: MONDAY, labels: ["class:dead-code"] }),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY);

    expect(trust.classes).toEqual([
      expect.objectContaining({ taskClass: "dead-code", tickets: 1, accepted: 0 }),
      expect.objectContaining({
        taskClass: "docs",
        tickets: 2,
        accepted: 2,
        cleanAccepted: 1,
        reworkRounds: 2,
        outsideCommits: 1,
      }),
    ]);
  });

  it("leaves out archived tickets whose PR never merged", () => {
    const archived = (card: WorkboardCard): WorkboardCard => ({
      ...card,
      metadata: { ...card.metadata, archivedAt: MONDAY },
    });
    const withPullRequest = (at: number, state: "open" | "merged") => {
      const { handoff } = published(at);
      return { handoff: { ...handoff, pullRequest: { state, checkedAt: at } } };
    };
    const cards = [
      ticket("shipped", { createdAt: MONDAY, worktree: published(MONDAY + HOUR) }),
      // Archiving a merged ticket tidies the board; its acceptance stays history.
      archived(
        ticket("tidied", {
          createdAt: MONDAY,
          worktree: withPullRequest(MONDAY + 3 * HOUR, "merged"),
        }),
      ),
      // An accepted ticket dropped before its PR merged shipped nothing.
      archived(
        ticket("abandoned", {
          createdAt: MONDAY,
          worktree: withPullRequest(MONDAY + HOUR, "open"),
        }),
      ),
      // Archive closes a ticket without a PR, so it is no outcome to score.
      archived(ticket("dropped", { createdAt: MONDAY })),
      archived(ticket("duplicate", { createdAt: MONDAY, blocked: true })),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY + 24 * HOUR);

    expect(trust.total).toMatchObject({ tickets: 2, accepted: 2, blocked: 0 });
    expect(trust.weeks.at(-1)).toMatchObject({ accepted: 2, medianLeadTimeMs: 2 * HOUR });
  });

  it("counts a question an operator answered as a human touch, one an agent answered not", () => {
    const answered = (operatorAnswers: number) => ({
      ...published(MONDAY),
      questions: { rounds: 1, operatorAnswers },
    });
    const cards = [
      ticket("agent", { createdAt: MONDAY, worktree: answered(0) }),
      ticket("operator", { createdAt: MONDAY, worktree: answered(1) }),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY);

    expect(trust.total).toMatchObject({
      accepted: 2,
      cleanAccepted: 1,
      blocked: 0,
      questionRounds: 2,
      operatorAnswers: 1,
    });
    expect(trust.weeks.at(-1)).toMatchObject({ accepted: 2, autonomous: 1 });
  });

  it("scores each verdict against whether the operator reworked that publish", () => {
    const at = MONDAY + HOUR;
    const reworked = { round: 1, pullRequestUrl: "u", acceptedAt: at, outsideCommits: 0 };
    const cards = [
      // Accepted after the first publish, then reworked: the accept verdict missed it.
      ticket("reopened", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          rework: reworked,
          reviews: [
            { round: 0, verdict: "accept", verdictModel: "openai/gpt-6.2-sol" },
            { round: 1, verdict: "accept", verdictModel: "mistral/mistral-large-latest" },
          ],
        },
      }),
      ticket("agreed", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          reviews: [{ round: 0, verdict: "accept", verdictModel: "openai/gpt-6.2-sol" }],
        },
      }),
      ticket("late", {
        createdAt: MONDAY,
        worktree: { ...published(at), reviews: [{ round: 0, verdict: "missed" }] },
      }),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY);
    expect(trust.total).toMatchObject({
      verdictRounds: 3,
      verdictAgreedRounds: 2,
      verdictCards: 2,
      verdictAgreedCards: 1,
      verdictMissed: 1,
    });
    // A fallback model's verdicts are counted apart from the main model's.
    expect(trust.verdictModels).toEqual([
      { model: "openai/gpt-6.2-sol", rounds: 2, agreed: 1 },
      { model: "mistral/mistral-large-latest", rounds: 1, agreed: 1 },
    ]);
  });

  it("leaves rework rounds that added no commit besides merges out of rework and disagreement, reworking only the round before a counted one", () => {
    const at = MONDAY + HOUR;
    const rework = { pullRequestUrl: "u", acceptedAt: at, outsideCommits: 0, unchangedRounds: [1] };
    const accept = (round: number) => ({ round, verdict: "accept" as const });
    const cards = [
      // Round 1 only merged main to clear a conflict: the round 0 accept held.
      ticket("merged", {
        createdAt: MONDAY,
        worktree: { ...published(at), rework: { ...rework, round: 1 }, reviews: [accept(0)] },
      }),
      // Round 2 changed code, reworking round 1's accept only: round 0's accept
      // held through the merge-only round 1.
      ticket("changed", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          rework: { ...rework, round: 2 },
          reviews: [accept(0), accept(1), accept(2)],
        },
      }),
      // The same shape at rung b: only round 1's agent accept and its passed verification were reworked.
      ticket("agent", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          rework: { ...rework, round: 2 },
          reviews: [0, 1, 2].map((round) =>
            Object.assign(accept(round), {
              decidedBy: "agent" as const,
              sampled: true,
              verification: { verdict: "pass" as const, startedAt: at, endedAt: at },
            }),
          ),
        },
      }),
    ];

    expect(projectWorkboardTrust(cards, "app", MONDAY).total).toMatchObject({
      accepted: 3,
      cleanAccepted: 1,
      reworkRounds: 2,
      verdictRounds: 4,
      verdictAgreedRounds: 3,
      verdictAgreedCards: 1,
      agentAccepts: 3,
      reworkedAccepts: 1,
      verifierScoredRounds: 3,
      verifierEscapes: 1,
    });
  });

  it("scores agent acceptances at rung b apart from shadow verdicts, with the sample and the board's rung", () => {
    const at = MONDAY + HOUR;
    const reworked = { round: 1, pullRequestUrl: "u", acceptedAt: at, outsideCommits: 0 };
    const cards = [
      // The sampled round 0 accept was reworked by its reader; round 1 held.
      ticket("reopened", {
        createdAt: MONDAY,
        labels: ["class:docs"],
        worktree: {
          ...published(at),
          rework: reworked,
          reviews: [
            { round: 0, verdict: "accept", decidedBy: "agent", sampled: true },
            { round: 1, verdict: "accept", decidedBy: "agent", sampled: true },
          ],
        },
      }),
      ticket("unread", {
        createdAt: MONDAY,
        labels: ["class:docs"],
        worktree: {
          ...published(at),
          reviews: [{ round: 0, verdict: "accept", decidedBy: "agent", sampled: false }],
        },
      }),
      ticket("shadow", {
        createdAt: MONDAY,
        labels: ["class:server"],
        worktree: { ...published(at), reviews: [{ round: 0, verdict: "accept" }] },
      }),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY, {
      classRungs: { docs: { rung: "b" } },
    });

    expect(trust.total).toMatchObject({
      verdictRounds: 1,
      verdictAgreedRounds: 1,
      verdictCards: 1,
      agentAccepts: 3,
      reworkedAccepts: 1,
      sampledRounds: 2,
      sampledAgreed: 1,
    });
    expect(
      trust.classes.map(({ taskClass, rung, agentAccepts }) => ({ taskClass, rung, agentAccepts })),
    ).toEqual([
      { taskClass: "docs", rung: "b", agentAccepts: 3 },
      { taskClass: "server", rung: "a", agentAccepts: 0 },
    ]);
    expect(projectWorkboardTrust(cards, "all", MONDAY).classes[0]).not.toHaveProperty("rung");
  });

  it("leaves a round the operator delegate decided out of the shadow and verifier agreement", () => {
    const at = MONDAY + HOUR;
    const verification = { verdict: "pass" as const };
    const cards = [
      ticket("blind", {
        createdAt: MONDAY,
        worktree: { ...published(at), reviews: [{ round: 0, verdict: "accept", verification }] },
      }),
      ticket("delegated", {
        createdAt: MONDAY,
        worktree: { ...published(at), reviews: [{ round: 0, verdict: "rework", verification }] },
      }),
    ];
    const delegated = expectDefined(cards[1], "delegated ticket");
    delegated.reviewDecisions = delegated.reviewDecisions?.map((row) =>
      row.kind === "operator_decision" ? { ...row, delegate: "agent:chef" } : row,
    );

    expect(projectWorkboardTrust(cards, "app", MONDAY).total).toMatchObject({
      tickets: 2,
      accepted: 2,
      verdictRounds: 1,
      verdictAgreedRounds: 1,
      verdictMissed: 0,
      verifiedRounds: 2,
      verifierScoredRounds: 1,
      agentAccepts: 0,
    });
  });

  it("leaves a spec card's round out of the shadow and verifier agreement, since the operator sees both", () => {
    const at = MONDAY + HOUR;
    const verification = { verdict: "pass" as const };
    const cards = [
      ticket("ticket", {
        createdAt: MONDAY,
        worktree: { ...published(at), reviews: [{ round: 0, verdict: "accept", verification }] },
      }),
      {
        ...ticket("spec", {
          createdAt: MONDAY,
          worktree: { ...published(at), reviews: [{ round: 0, verdict: "rework", verification }] },
        }),
        kind: "spec" as const,
      },
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY);
    expect(trust.total).toMatchObject({
      tickets: 2,
      verdictRounds: 1,
      verdictAgreedRounds: 1,
      verifiedRounds: 2,
      verifierScoredRounds: 1,
      verifierAgreedRounds: 1,
      verifierEscapes: 0,
    });
    expect(trust.verdictModels).toEqual([{ rounds: 1, agreed: 1 }]);
  });

  it.each([
    ["gave no valid report", { reportMissing: true } as const],
    ["could not run the proof", { notRun: true } as const],
  ])("counts a round whose verifier %s as neither verified nor scored", (_name, flag) => {
    const at = MONDAY + HOUR;
    const cards = [
      ticket("missing", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          reviews: [
            {
              round: 0,
              verdict: "missed",
              verification: { verdict: "error", ...flag },
            },
          ],
        },
      }),
    ];

    expect(projectWorkboardTrust(cards, "app", MONDAY).total).toMatchObject({
      accepted: 1,
      verifiedRounds: 0,
      verifierFailed: 0,
      verifierScoredRounds: 0,
      verifierAgreedRounds: 0,
      verifierCatches: 0,
    });
  });

  it("scores verifications against the person who decided, leaving an agent's own rework out", () => {
    const at = MONDAY + HOUR;
    const reworked = { round: 1, pullRequestUrl: "u", acceptedAt: at, outsideCommits: 0 };
    const verified = (verdict: "pass" | "fail" | "error") => ({
      verification: { verdict, model: "openai/gpt-6-sol" },
    });
    const cards = [
      // The operator reworked a passed round (an escape), then accepted a failed one (disagreed).
      ticket("operator", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          rework: reworked,
          reviews: [
            { round: 0, verdict: "accept", ...verified("pass") },
            { round: 1, verdict: "missed", ...verified("fail") },
          ],
        },
      }),
      // An agent reworked after a fail (not scored), then a sampled accept of a pass held.
      ticket("agent", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          rework: reworked,
          reviews: [
            { round: 0, verdict: "rework", decidedBy: "agent", ...verified("fail") },
            { round: 1, verdict: "accept", decidedBy: "agent", sampled: true, ...verified("pass") },
          ],
        },
      }),
      // An unsampled agent accept is nobody's decision to score; an error counts as not pass.
      ticket("unsampled", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          reviews: [
            {
              round: 0,
              verdict: "accept",
              decidedBy: "agent",
              sampled: false,
              ...verified("error"),
            },
          ],
        },
      }),
      // The operator reworked a failed round: a catch.
      ticket("caught", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          rework: reworked,
          reviews: [{ round: 0, verdict: "rework", ...verified("fail") }],
        },
      }),
      // The operator decided a rung b round with the verification in view: not scored.
      ticket("seen", {
        createdAt: MONDAY,
        worktree: {
          ...published(at),
          reviews: [{ round: 0, verdict: "accept", rung: "b", ...verified("fail") }],
        },
      }),
      ticket("unverified", {
        createdAt: MONDAY,
        worktree: { ...published(at), reviews: [{ round: 0, verdict: "accept" }] },
      }),
    ];

    expect(projectWorkboardTrust(cards, "app", MONDAY).total).toMatchObject({
      verifiedRounds: 7,
      verifierFailed: 4,
      verifierScoredRounds: 4,
      verifierAgreedRounds: 2,
      verifierEscapes: 1,
      verifierCatches: 1,
    });
  });

  it("scores the verifier's visual read against the operator's visual check", () => {
    const at = MONDAY + HOUR;
    const visual = (
      verifier: "looks_right" | "problem" | "not_checked",
      operator: "looks_right" | "problem",
    ) => ({ verification: { verdict: "pass" as const, visual: { verifier, operator } } });
    const cards = [
      ticket("agreed", {
        createdAt: MONDAY,
        labels: ["class:ios"],
        worktree: {
          ...published(at),
          reviews: [
            { round: 0, verdict: "accept", ...visual("looks_right", "looks_right") },
            { round: 1, verdict: "accept", ...visual("problem", "problem") },
          ],
        },
      }),
      ticket("disagreed", {
        createdAt: MONDAY,
        labels: ["class:ios"],
        worktree: {
          ...published(at),
          reviews: [{ round: 0, verdict: "accept", ...visual("looks_right", "problem") }],
        },
      }),
      ticket("unscored", {
        createdAt: MONDAY,
        labels: ["class:ios"],
        worktree: {
          ...published(at),
          reviews: [
            { round: 0, verdict: "accept", ...visual("not_checked", "looks_right") },
            { round: 1, verdict: "accept", verification: { verdict: "pass" } },
          ],
        },
      }),
    ];

    const trust = projectWorkboardTrust(cards, "app", MONDAY);
    expect(trust.total).toMatchObject({ visualRounds: 3, visualAgreedRounds: 2 });
    expect(trust.classes.find((row) => row.taskClass === "ios")).toMatchObject({
      visualRounds: 3,
      visualAgreedRounds: 2,
    });
  });

  it("counts blind rounds by the rung that decided them, leaving out rounds the operator saw", () => {
    const blindSince = Date.parse("2026-10-11T13:01:00+02:00");
    const before = blindSince - HOUR;
    const after = blindSince + HOUR;
    const cards = [
      ticket("seen", {
        createdAt: before,
        labels: ["class:docs"],
        worktree: {
          ...published(before),
          reviews: [{ round: 0, verdict: "accept", publishedAt: before }],
        },
      }),
      ticket("operator", {
        createdAt: before,
        labels: ["class:docs"],
        worktree: {
          ...published(after),
          reviews: [{ round: 0, verdict: "accept", publishedAt: after }],
        },
      }),
      // Accepted by the agent at rung b, then demoted: the operator decided round 1 at rung a.
      ticket("demoted", {
        createdAt: before,
        labels: ["class:docs"],
        worktree: {
          ...published(after),
          rework: { round: 1, pullRequestUrl: "u", acceptedAt: after, outsideCommits: 0 },
          reviews: [
            { round: 0, verdict: "accept", decidedBy: "agent", sampled: true, publishedAt: after },
            { round: 1, verdict: "missed", publishedAt: after + HOUR },
          ],
        },
      }),
      // An agent accept at rung c counts at c; one recorded before rung c existed counts at b.
      ticket("at-c", {
        createdAt: before,
        labels: ["class:docs"],
        worktree: {
          ...published(after),
          reviews: [
            { round: 0, verdict: "accept", decidedBy: "agent", rung: "c", publishedAt: after },
          ],
        },
      }),
    ];

    const [docs] = projectWorkboardTrust(cards, "app", after).classes;

    expect(docs).toMatchObject({ tickets: 4, accepted: 4, verdictRounds: 2 });
    expect(docs?.blind.c).toMatchObject({ tickets: 1, accepted: 1, agentAccepts: 1 });
    expect(docs?.blind.a).toMatchObject({
      tickets: 2,
      accepted: 1,
      cleanAccepted: 1,
      verdictRounds: 1,
      verdictAgreedRounds: 1,
      verdictMissed: 1,
      verdictMissedRecent: 1,
      agentAccepts: 0,
    });
    expect(docs?.blind.b).toMatchObject({
      tickets: 1,
      accepted: 1,
      cleanAccepted: 0,
      verdictRounds: 0,
      agentAccepts: 1,
      reworkedAccepts: 1,
      sampledRounds: 1,
    });
  });

  it("counts a class since its rung last changed, keeping older reworked accepts all-time only", () => {
    const since = MONDAY + 24 * HOUR;
    const reworkedAccept = (id: string, publishedAt: number) =>
      ticket(id, {
        createdAt: MONDAY,
        labels: ["class:docs"],
        worktree: {
          ...published(publishedAt),
          rework: { round: 1, pullRequestUrl: "u", acceptedAt: publishedAt, outsideCommits: 0 },
          reviews: [
            { round: 0, verdict: "accept", decidedBy: "agent", sampled: true, publishedAt },
          ],
        },
      });
    const cards = [
      reworkedAccept("before", since - HOUR),
      reworkedAccept("after", since + HOUR),
      ticket("server", {
        createdAt: MONDAY,
        labels: ["class:server"],
        worktree: { ...published(since), reviews: [{ round: 0, verdict: "accept" }] },
      }),
    ];

    const [docs, server] = projectWorkboardTrust(cards, "app", since + 2 * HOUR, {
      classRungs: { docs: { rung: "b", since }, server: { rung: "b" } },
    }).classes;

    expect(docs).toMatchObject({ rungSince: since, agentAccepts: 2, reworkedAccepts: 2 });
    expect(docs?.sinceRung).toMatchObject({
      tickets: 1,
      accepted: 1,
      agentAccepts: 1,
      reworkedAccepts: 1,
    });
    expect(server).not.toHaveProperty("rungSince");
    expect(server).not.toHaveProperty("sinceRung");
  });

  it("counts missed verdicts among the newest 10 operator rounds by publish time", () => {
    const round = (id: string, verdict: "accept" | "missed", publishedAt?: number) =>
      ticket(id, {
        createdAt: MONDAY,
        worktree: {
          ...published(MONDAY),
          reviews: [{ round: 0, verdict, ...(publishedAt === undefined ? {} : { publishedAt }) }],
        },
      });
    const older = [
      round("unrecorded", "missed"),
      round("oldest", "missed", MONDAY),
      ...Array.from({ length: 10 }, (_, index) =>
        round(`newer-${index}`, "accept", MONDAY + (index + 1) * HOUR),
      ),
    ];

    expect(projectWorkboardTrust(older, "app", MONDAY).total).toMatchObject({
      verdictMissed: 2,
      verdictMissedRecent: 0,
    });
    const latest = [...older, round("latest", "missed", MONDAY + 20 * HOUR)];
    expect(projectWorkboardTrust(latest, "app", MONDAY).total).toMatchObject({
      verdictMissed: 3,
      verdictMissedRecent: 1,
    });
  });
});

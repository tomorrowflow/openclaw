import type {
  WorkboardCard,
  WorkboardCardStage,
  WorkboardStatus,
} from "@openclaw/workboard-contract";
import { nodeReviewReadiness } from "./review-readiness.js";

function enteredAt(card: WorkboardCard, status: WorkboardStatus): number | undefined {
  return card.events?.findLast((event) => event.toStatus === status)?.at;
}

function since(at: number | undefined): { since?: number } {
  return at === undefined ? {} : { since: at };
}

function nodeClaudeTarget(card: WorkboardCard) {
  // Not nodeTicketTarget: importing node-ticket.ts would pull this module into
  // the store's import cycle.
  const target = card.metadata?.automation?.target;
  return target?.kind === "node-claude" ? target : undefined;
}

/**
 * A node ticket's draft PR, from its first publish on: the published round's
 * PR, else the PR a rework round builds on. A publish can open a new PR when
 * the old one was closed, so the published URL wins over the rework record.
 * `publishedRound` is the newest round on the PR branch: the current round
 * once published, else the round before a rework, which only starts from a
 * publish.
 */
export function workboardCardPullRequest(
  card: WorkboardCard,
): { url: string; publishedRound: number } | undefined {
  if (card.metadata?.archivedAt) {
    return undefined;
  }
  const worktree = nodeClaudeTarget(card)?.worktree;
  if (worktree?.handoff?.phase === "published") {
    return { url: worktree.handoff.pullRequestUrl, publishedRound: worktree.rework?.round ?? 0 };
  }
  return worktree?.rework
    ? { url: worktree.rework.pullRequestUrl, publishedRound: worktree.rework.round - 1 }
    : undefined;
}

/**
 * The stage an operator sees for a card, from its status, its queued start,
 * and its node ticket handoff. Pure, so list reads and the board overview
 * derive the same answer. Reads comments only for whether a verdict exists,
 * never its content, which stays hidden until the operator decides.
 * `startHeld` says the deploy's start hold is on (see `nodeReviewReadiness`).
 */
export function workboardCardStage(
  card: WorkboardCard,
  now = Date.now(),
  startHeld = false,
): WorkboardCardStage | undefined {
  if (card.metadata?.archivedAt) {
    return undefined;
  }
  const target = nodeClaudeTarget(card);
  const worktree = target?.worktree;
  const handoff = worktree?.handoff;
  const startRequest = card.startRequest;
  if (card.status === "blocked") {
    return { kind: "blocked", ...since(enteredAt(card, "blocked")) };
  }
  if (startRequest) {
    return { kind: "queued", since: startRequest.requestedAt };
  }
  if (card.status === "running") {
    const attempts = card.metadata?.attempts ?? [];
    const current = attempts.at(-1);
    const reworkRound = worktree?.feedback?.kind === "rework" ? worktree.rework?.round : undefined;
    return {
      kind: "running",
      ...since(current?.status === "running" ? current.startedAt : enteredAt(card, "running")),
      ...(target ? { nodeId: target.nodeId } : {}),
      ...(reworkRound ? { reworkRound } : {}),
      ...(attempts.length ? { attempt: attempts.length } : {}),
    };
  }
  // Idle statuses have no stage, even when a reopened ticket keeps its handoff.
  if (card.status !== "review" && card.status !== "done") {
    return undefined;
  }
  switch (handoff?.phase) {
    case "questions":
      if (card.status === "done") {
        break;
      }
      return {
        kind: "questions",
        since: handoff.askedAt,
        ...(handoff.escalatedAt === undefined ? {} : { escalatedAt: handoff.escalatedAt }),
      };
    case "grilling":
      if (card.status === "done") {
        break;
      }
      return { kind: "grilling", since: handoff.askedAt, round: worktree?.grill?.rounds ?? 1 };
    case "imported":
      if (card.status !== "done") {
        // A probe is never reviewed, so it has no verdict to wait for.
        const readiness =
          worktree && !card.metadata?.automation?.probe
            ? nodeReviewReadiness(card, worktree, handoff, now, { startHeld })
            : { kind: "ready" as const, since: handoff.importedAt };
        switch (readiness.kind) {
          case "verifying":
          case "reviewing":
            return { kind: readiness.kind, since: readiness.since };
          case "incomplete":
            return {
              kind: "review_incomplete",
              since: readiness.since,
              missing: [...readiness.missing],
            };
          case "ready":
            return { kind: "awaiting_review", since: readiness.since };
        }
      }
      break;
    case "published":
      return {
        kind: "published",
        since: handoff.publishedAt,
        pullRequestUrl: handoff.pullRequestUrl,
        reworkRound: worktree?.rework?.round ?? 0,
        ...(handoff.pullRequest ? { pullRequestState: handoff.pullRequest.state } : {}),
      };
    case "pending":
    case undefined:
      break;
  }
  return card.status === "review"
    ? { kind: "review", ...since(enteredAt(card, "review")) }
    : { kind: "done", ...since(card.completedAt ?? enteredAt(card, "done")) };
}

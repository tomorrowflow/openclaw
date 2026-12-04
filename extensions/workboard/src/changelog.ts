import {
  WORKBOARD_HEALTH_LEVELS,
  type WorkboardCard,
  type WorkboardChangelogCardFact,
  type WorkboardChangelogConfirmedHealth,
  type WorkboardChangelogEntry,
  type WorkboardChangelogFacts,
  type WorkboardChangelogFreshness,
  type WorkboardChangelogView,
  type WorkboardClassRung,
} from "@openclaw/workboard-contract";
import { z } from "zod";
import { definedFields } from "../record-fields.js";
import { nodeTicketTarget } from "./node-ticket.js";
import { publishedReviewRounds } from "./review-decisions.js";

const DAY_MS = 24 * 60 * 60_000;
const STALE_AFTER_MS = 2 * DAY_MS;
const VERY_STALE_AFTER_MS = 7 * DAY_MS;
const MAX_FACT_DECISIONS = 5;

export const changelogNarrativeSchema = z
  .string()
  .trim()
  .min(1, "narrative is required.")
  .max(8000, "narrative must be at most 8000 characters.");
export const changelogHealthLevelSchema = z.enum(WORKBOARD_HEALTH_LEVELS);
export const changelogHealthReasonSchema = z
  .string()
  .trim()
  .max(500, "the health reason must be at most 500 characters.");

/** A window covers `(start, end]`, so consecutive entries share no instant. */
type ChangelogWindow = { start: number; end: number };

function within(at: number | undefined, window: ChangelogWindow): at is number {
  return at !== undefined && at > window.start && at <= window.end;
}

/**
 * When a card moved: it completed, its PR merged, or a review round was sent
 * back. A merge moves the board when the sync observed it (`checkedAt`, which
 * the sync writes once, with the first merged read), not when GitHub merged
 * it: the sync can lag the merge by minutes or a Gateway outage, and a merge
 * dated before a window's end but recorded after it would otherwise fall in
 * no window. A rework is the decision that reopened the round (the operator's, or
 * the deciding agent's at rung b or c), not an advisory `Verdict: rework`.
 */
function cardMovement(card: WorkboardCard) {
  const handoff = nodeTicketTarget(card)?.worktree?.handoff;
  const pullRequest = handoff?.phase === "published" ? handoff.pullRequest : undefined;
  const merged = pullRequest?.state === "merged" && pullRequest.mergedAt !== undefined;
  return {
    completedAt: card.completedAt,
    mergedAt: merged ? pullRequest.mergedAt : undefined,
    mergeObservedAt: merged ? pullRequest.checkedAt : undefined,
    reworkedAt: (card.reviewDecisions ?? []).flatMap((decision) =>
      decision.kind === "operator_decision" &&
      decision.outcome === "rework" &&
      decision.decidedAt !== undefined
        ? [decision.decidedAt]
        : [],
    ),
  };
}

function cardFact(card: WorkboardCard, mergedAt: number | undefined): WorkboardChangelogCardFact {
  const worktree = nodeTicketTarget(card)?.worktree;
  const handoff = worktree?.handoff;
  const round = worktree?.rounds?.at(-1);
  const verdict = publishedReviewRounds(card).at(-1);
  const decisions = round?.decisions?.slice(0, MAX_FACT_DECISIONS).map((row) => row.decision);
  return definedFields<WorkboardChangelogCardFact>({
    cardId: card.id,
    title: card.title,
    pullRequestUrl: handoff?.phase === "published" ? handoff.pullRequestUrl : undefined,
    mergedAt,
    completedAt: card.completedAt,
    changes: round?.changes?.totals,
    finalVerdict: verdict && {
      verdict: verdict.verdict,
      decidedBy: verdict.decidedBy ?? "operator",
    },
    reworkRounds: worktree?.rework?.round ?? 0,
    decisions: decisions?.length ? decisions : undefined,
  });
}

/**
 * What moved on a board in a window: the cards that completed or merged, the
 * rounds sent back to rework, and the classes that changed rung. Probe cards
 * are the operator's experiments and are left out, as in the merge digest.
 */
export function projectChangelogFacts(
  cards: readonly WorkboardCard[],
  classRungs: Record<string, WorkboardClassRung> | undefined,
  window: ChangelogWindow,
): WorkboardChangelogFacts {
  const facts: WorkboardChangelogFacts = { cards: [], reworks: [], rungChanges: [] };
  for (const card of cards) {
    if (card.metadata?.automation?.probe) {
      continue;
    }
    const moved = cardMovement(card);
    if (within(moved.completedAt, window) || within(moved.mergeObservedAt, window)) {
      facts.cards.push(cardFact(card, moved.mergedAt));
    }
    for (const at of moved.reworkedAt) {
      if (within(at, window)) {
        facts.reworks.push({ cardId: card.id, title: card.title, at });
      }
    }
  }
  for (const [taskClass, entry] of Object.entries(classRungs ?? {})) {
    if (within(entry.since, window)) {
      facts.rungChanges.push({ taskClass, rung: entry.rung, since: entry.since });
    }
  }
  facts.cards.sort(
    (left, right) =>
      (left.mergedAt ?? left.completedAt ?? 0) - (right.mergedAt ?? right.completedAt ?? 0),
  );
  facts.reworks.sort((left, right) => left.at - right.at);
  facts.rungChanges.sort((left, right) => left.since - right.since);
  return facts;
}

/** The last time any card of the board completed, merged, or was sent back to rework. */
export function lastChangelogMovement(cards: readonly WorkboardCard[]): number | undefined {
  let last: number | undefined;
  for (const card of cards) {
    if (card.metadata?.automation?.probe) {
      continue;
    }
    const moved = cardMovement(card);
    for (const at of [moved.completedAt, moved.mergeObservedAt, ...moved.reworkedAt]) {
      if (at !== undefined && (last === undefined || at > last)) {
        last = at;
      }
    }
  }
  return last;
}

/**
 * How current a board's changelog is. A board whose cards have not moved since
 * the newest entry, or since the last confirmation, never goes stale however
 * old they are. A health nobody confirmed cannot be very stale.
 */
export function changelogFreshness(input: {
  now: number;
  /** The newest entry's window end; absent when the board has no entry. */
  windowEnd?: number;
  /** When the operator last confirmed a health. */
  confirmedAt?: number;
  lastMovedAt?: number;
}): WorkboardChangelogFreshness {
  const { now, windowEnd, confirmedAt, lastMovedAt } = input;
  if (windowEnd === undefined) {
    return "none";
  }
  const movedSince = (at: number) => lastMovedAt !== undefined && lastMovedAt > at;
  if (
    confirmedAt !== undefined &&
    now - confirmedAt > VERY_STALE_AFTER_MS &&
    movedSince(confirmedAt)
  ) {
    return "very_stale";
  }
  return now - windowEnd > STALE_AFTER_MS && movedSince(windowEnd) ? "stale" : "fresh";
}

/** `entries` newest first; `confirmed` is the board's last confirmed health, on whichever entry. */
export function projectChangelogView(
  entries: WorkboardChangelogEntry[],
  confirmed: WorkboardChangelogConfirmedHealth | undefined,
  lastMovedAt: number | undefined,
  now: number,
): WorkboardChangelogView {
  const newest = entries[0];
  // The newest entry stays open to confirmation until the operator confirms it,
  // even at the level already confirmed: that re-confirms and resets very_stale.
  const proposed =
    newest && !newest.confirmedHealth
      ? {
          ...newest.proposedHealth,
          entryId: newest.id,
          differs: newest.proposedHealth.level !== confirmed?.level,
        }
      : undefined;
  return {
    entries,
    health: {
      ...(confirmed ? { confirmed } : {}),
      ...(proposed ? { proposal: proposed } : {}),
      freshness: changelogFreshness({
        now,
        windowEnd: newest?.windowEnd,
        confirmedAt: confirmed?.confirmedAt,
        lastMovedAt,
      }),
    },
  };
}

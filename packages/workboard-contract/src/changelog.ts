// A project board's changelog: what moved per period, why, and how the board stands.

import type { WorkboardRung } from "./index.js";

export const WORKBOARD_HEALTH_LEVELS = ["on_track", "at_risk", "blocked"] as const;
export type WorkboardHealthLevel = (typeof WORKBOARD_HEALTH_LEVELS)[number];

/**
 * One card that completed or merged in an entry's window, as the store read
 * it when the entry was written. `changes` totals its last round's import,
 * `finalVerdict` is its last published round, and `decisions` are the first
 * rows of that round's decision trail.
 */
export type WorkboardChangelogCardFact = {
  cardId: string;
  title: string;
  pullRequestUrl?: string;
  mergedAt?: number;
  completedAt?: number;
  changes?: { files: number; added: number; deleted: number };
  finalVerdict?: { verdict: "accept" | "rework" | "missed"; decidedBy: "agent" | "operator" };
  reworkRounds: number;
  decisions?: string[];
};

export type WorkboardChangelogRungChange = {
  taskClass: string;
  rung: WorkboardRung;
  since: number;
};

export type WorkboardChangelogFacts = {
  cards: WorkboardChangelogCardFact[];
  /** Review rounds decided `rework` in the window, by the operator or the deciding agent. */
  reworks: Array<{ cardId: string; title: string; at: number }>;
  rungChanges: WorkboardChangelogRungChange[];
};

export type WorkboardChangelogConfirmedHealth = {
  level: WorkboardHealthLevel;
  reason?: string;
  confirmedAt: number;
};

/**
 * One changelog entry. The store snapshots `facts` for `(windowStart,
 * windowEnd]` when the entry is written; the author supplies `narrative`
 * (Markdown) and `proposedHealth`. A board's first entry is its `baseline` and
 * carries no facts. The operator confirms a health, and marks or edits an
 * entry, which sets `reviewedAt`.
 */
export type WorkboardChangelogEntry = {
  id: string;
  boardId: string;
  kind: "baseline" | "period";
  windowStart: number;
  windowEnd: number;
  createdAt: number;
  narrative: string;
  proposedHealth: { level: WorkboardHealthLevel; reason: string };
  confirmedHealth?: WorkboardChangelogConfirmedHealth;
  reviewedAt?: number;
  facts: WorkboardChangelogFacts;
};

/**
 * How current the changelog is. `stale`: cards moved after the newest entry's
 * window, which ended more than 2 days ago. `very_stale`: the last confirmed
 * health is older than 7 days and cards moved since. `none`: no entry yet.
 */
export type WorkboardChangelogFreshness = "fresh" | "stale" | "very_stale" | "none";

/** `workboard.changelog.list`: a board's entries, newest first, and its health. */
export type WorkboardChangelogView = {
  entries: WorkboardChangelogEntry[];
  health: {
    /** The health the operator confirmed last. */
    confirmed?: WorkboardChangelogConfirmedHealth;
    /**
     * The newest entry's proposal while the operator has not confirmed that
     * entry. `differs` is whether its level differs from `confirmed`; an
     * unconfirmed proposal at the confirmed level still re-confirms.
     */
    proposal?: {
      level: WorkboardHealthLevel;
      reason: string;
      entryId: string;
      differs: boolean;
    };
    freshness: WorkboardChangelogFreshness;
  };
};

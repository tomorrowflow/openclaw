import { randomUUID } from "node:crypto";
import type {
  WorkboardChangelogEntry,
  WorkboardChangelogFacts,
  WorkboardChangelogView,
  WorkboardHealthLevel,
} from "@openclaw/workboard-contract";
import { lastChangelogMovement, projectChangelogFacts, projectChangelogView } from "./changelog.js";
import { WorkboardBoardStore } from "./store-boards.js";
import { normalizeBoardIdRequired } from "./store-normalizers.js";

const DEFAULT_CHANGELOG_LIMIT = 20;

/** What the next entry of a board would cover, as `workboard_changelog` prepare returns it. */
export type WorkboardChangelogPreparation = {
  board: { id: string; name?: string };
  /** The newest entry, without its facts. */
  lastEntry?: Omit<WorkboardChangelogEntry, "facts">;
  needsBaseline: boolean;
  window: { start: number; end: number };
  facts: WorkboardChangelogFacts;
};

function withoutFacts({ facts: _facts, ...entry }: WorkboardChangelogEntry) {
  return entry;
}

/** A project board's changelog: entries snapshot the board's facts when they are written. */
export class WorkboardBoardChangelogStore extends WorkboardBoardStore {
  /**
   * The window the next entry covers, from the newest entry's end to `now`,
   * and what moved in it. A board's first entry is its baseline: it starts the
   * series at `now` and snapshots no cards.
   */
  private async nextChangelogWindow(board: unknown, now: number) {
    const boardId = normalizeBoardIdRequired(board);
    const stored = (await this.boardStore.lookup(boardId))?.board;
    if (!stored) {
      throw new Error(`board not found: ${boardId}`);
    }
    if (!stored.orchestration?.defaultTarget) {
      throw new Error(
        `Board ${boardId} is not a project board (it has no node target); only project boards keep a changelog.`,
      );
    }
    const [lastEntry] = await this.changelogStore.entries(boardId, 1);
    const window = { start: lastEntry?.windowEnd ?? now, end: now };
    const facts: WorkboardChangelogFacts = lastEntry
      ? projectChangelogFacts(await this.list({ boardId }), stored.orchestration.classRungs, window)
      : { cards: [], reworks: [], rungChanges: [] };
    return { board: stored, lastEntry, window, facts };
  }

  async prepareChangelogEntry(
    board: unknown,
    now = Date.now(),
  ): Promise<WorkboardChangelogPreparation> {
    const next = await this.nextChangelogWindow(board, now);
    return {
      board: { id: next.board.id, ...(next.board.name ? { name: next.board.name } : {}) },
      ...(next.lastEntry ? { lastEntry: withoutFacts(next.lastEntry) } : {}),
      needsBaseline: !next.lastEntry,
      window: next.window,
      facts: next.facts,
    };
  }

  /**
   * Writes the board's next entry with the facts as they are now. A period
   * entry needs something that moved, so a retried write adds nothing: the
   * first one took the window.
   */
  async writeChangelogEntry(
    input: {
      boardId: unknown;
      narrative: string;
      proposedHealth: { level: WorkboardHealthLevel; reason: string };
    },
    // Accepted edge: a card mutation stamped just before this `now` but queued
    // behind this write can land exactly at windowEnd, and a rare miss is cheaper than fencing.
    now = Date.now(),
  ): Promise<WorkboardChangelogEntry> {
    return await this.enqueueMutation(async () => {
      const { board, lastEntry, window, facts } = await this.nextChangelogWindow(
        input.boardId,
        now,
      );
      if (lastEntry && !facts.cards.length && !facts.reworks.length && !facts.rungChanges.length) {
        throw new Error(
          `Nothing moved on board ${board.id} since its last changelog entry (${new Date(lastEntry.windowEnd).toISOString()}); no entry was written.`,
        );
      }
      const entry: WorkboardChangelogEntry = {
        id: randomUUID(),
        boardId: board.id,
        kind: lastEntry ? "period" : "baseline",
        windowStart: window.start,
        windowEnd: window.end,
        createdAt: now,
        narrative: input.narrative,
        proposedHealth: input.proposedHealth,
        facts,
      };
      await this.changelogStore.register(entry);
      return entry;
    });
  }

  async changelog(
    input: { boardId: unknown; limit?: number },
    now = Date.now(),
  ): Promise<WorkboardChangelogView> {
    const boardId = normalizeBoardIdRequired(input.boardId);
    const [entries, confirmed] = await Promise.all([
      this.changelogStore.entries(boardId, input.limit ?? DEFAULT_CHANGELOG_LIMIT),
      this.changelogStore.latestConfirmedHealth(boardId),
    ]);
    // Freshness asks whether cards moved since the newest entry; no entry, no question.
    const lastMovedAt = entries.length
      ? lastChangelogMovement(await this.list({ boardId }))
      : undefined;
    return projectChangelogView(entries, confirmed, lastMovedAt, now);
  }

  /** The operator's edit of an entry. A new narrative counts as having reviewed it. */
  async updateChangelogEntry(
    id: string,
    patch: {
      narrative?: string;
      reviewed?: true;
      confirmHealth?: { level: WorkboardHealthLevel; reason?: string };
    },
    now = Date.now(),
  ): Promise<WorkboardChangelogEntry> {
    return await this.enqueueMutation(async () => {
      const entry = await this.changelogStore.lookup(id);
      if (!entry) {
        throw new Error(`changelog entry not found: ${id}`);
      }
      const next: WorkboardChangelogEntry = {
        ...entry,
        ...(patch.narrative === undefined ? {} : { narrative: patch.narrative }),
        ...(patch.narrative !== undefined || patch.reviewed ? { reviewedAt: now } : {}),
        ...(patch.confirmHealth
          ? {
              confirmedHealth: {
                level: patch.confirmHealth.level,
                ...(patch.confirmHealth.reason ? { reason: patch.confirmHealth.reason } : {}),
                confirmedAt: now,
              },
            }
          : {}),
      };
      await this.changelogStore.register(next);
      return next;
    });
  }
}

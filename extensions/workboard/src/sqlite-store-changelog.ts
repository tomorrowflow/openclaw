import type {
  WorkboardChangelogConfirmedHealth,
  WorkboardChangelogEntry,
} from "@openclaw/workboard-contract";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import {
  numberValue,
  requiredNumber,
  requiredString,
  stringValue,
  type Row,
} from "./sqlite-store-records.js";
import type { WorkboardSqlConnection } from "./sqlite-store-schema.js";

function readEntry(row: Row): WorkboardChangelogEntry {
  const confirmedAt = numberValue(row, "confirmed_at");
  const confirmedReason = stringValue(row, "confirmed_reason");
  const reviewedAt = numberValue(row, "reviewed_at");
  return {
    id: requiredString(row, "id"),
    boardId: requiredString(row, "board_id"),
    // SAFETY: `register` persists the entry's kind and health levels unchanged.
    kind: requiredString(row, "kind") as WorkboardChangelogEntry["kind"],
    windowStart: requiredNumber(row, "window_start"),
    windowEnd: requiredNumber(row, "window_end"),
    createdAt: requiredNumber(row, "created_at"),
    narrative: requiredString(row, "narrative"),
    proposedHealth: {
      level: requiredString(
        row,
        "proposed_level",
      ) as WorkboardChangelogEntry["proposedHealth"]["level"],
      reason: requiredString(row, "proposed_reason"),
    },
    ...(confirmedAt === undefined
      ? {}
      : {
          confirmedHealth: {
            level: requiredString(
              row,
              "confirmed_level",
            ) as WorkboardChangelogConfirmedHealth["level"],
            ...(confirmedReason ? { reason: confirmedReason } : {}),
            confirmedAt,
          },
        }),
    ...(reviewedAt === undefined ? {} : { reviewedAt }),
    // SAFETY: `register` serialized the entry's facts unchanged.
    facts: JSON.parse(requiredString(row, "facts_json")) as WorkboardChangelogEntry["facts"],
  };
}

/** The changelog entry table. `register` writes a new entry or the operator's edit of one. */
export class WorkboardSqliteChangelogStore {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{ workboard_changelog_entries: Row }>(db)
      .selectFrom("workboard_changelog_entries")
      .selectAll();
  }

  register(entry: WorkboardChangelogEntry): void {
    const values = {
      board_id: entry.boardId,
      kind: entry.kind,
      window_start: entry.windowStart,
      window_end: entry.windowEnd,
      created_at: entry.createdAt,
      narrative: entry.narrative,
      proposed_level: entry.proposedHealth.level,
      proposed_reason: entry.proposedHealth.reason,
      confirmed_level: entry.confirmedHealth?.level ?? null,
      confirmed_reason: entry.confirmedHealth?.reason ?? null,
      confirmed_at: entry.confirmedHealth?.confirmedAt ?? null,
      reviewed_at: entry.reviewedAt ?? null,
      facts_json: JSON.stringify(entry.facts),
    };
    executeSqliteQuerySync(
      this.db,
      getNodeSqliteKysely<{ workboard_changelog_entries: Row }>(this.db)
        .insertInto("workboard_changelog_entries")
        .values({ id: entry.id, ...values })
        .onConflict((conflict) => conflict.column("id").doUpdateSet(values)),
    );
  }

  lookup(id: string): WorkboardChangelogEntry | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("id", "=", id));
    return row && readEntry(row);
  }

  /** A board's entries, newest window first. */
  entries(boardId: string, limit: number): WorkboardChangelogEntry[] {
    return Array.from(
      iterateSqliteQuerySync(
        this.db,
        this.rowsQuery.where("board_id", "=", boardId).orderBy("window_end", "desc").limit(limit),
      ),
      readEntry,
    );
  }

  /** The health the operator confirmed last on the board, on whichever entry. */
  latestConfirmedHealth(boardId: string): WorkboardChangelogConfirmedHealth | undefined {
    const row = executeSqliteQueryTakeFirstSync(
      this.db,
      this.rowsQuery
        .where("board_id", "=", boardId)
        .where("confirmed_at", "is not", null)
        .orderBy("confirmed_at", "desc")
        .limit(1),
    );
    return row && readEntry(row).confirmedHealth;
  }
}

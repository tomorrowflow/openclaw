import type { DatabaseSync } from "node:sqlite";
import type {
  WorkboardAutomation,
  WorkboardCard,
  WorkboardComment,
  WorkboardReviewDecision,
} from "@openclaw/workboard-contract";
import { runSqliteImmediateTransactionSync } from "openclaw/plugin-sdk/sqlite-worker-runtime";
import {
  type PublishedReviewRound,
  publishedRoundDecisions,
  withVerdictDecision,
  withVerificationDecision,
  withVisualCheckDecision,
} from "./review-decisions.js";
import { currentNodeVerification, reviewVerdictOf } from "./review-readiness.js";

/** A decision's fields that have no column: those of its kind. Null when it has none. */
export function reviewDecisionDetailJson(decision: WorkboardReviewDecision): string | null {
  const {
    id: _id,
    round: _round,
    kind: _kind,
    outcome: _outcome,
    actor: _actor,
    sessionKey: _sessionKey,
    commentId: _commentId,
    decidedAt: _decidedAt,
    ...detail
  } = decision;
  const json = JSON.stringify(detail);
  return json === "{}" ? null : json;
}

/**
 * The rows an imported round that waits for its decision would have by now:
 * its finished verifications, the operator's visual check, and the verdict
 * comments posted since the import, the newest with the recorded session.
 */
function withImportedRoundDecisions(
  card: Pick<WorkboardCard, "metadata" | "reviewDecisions">,
  comments: WorkboardComment[],
): WorkboardReviewDecision[] | undefined {
  const worktree = card.metadata?.automation?.target?.worktree;
  const handoff = worktree?.handoff;
  if (!worktree || handoff?.phase !== "imported") {
    return card.reviewDecisions;
  }
  let reviewDecisions = card.reviewDecisions;
  const add = (rows: WorkboardReviewDecision[] | undefined) => {
    reviewDecisions = rows ?? reviewDecisions;
  };
  for (const slot of ["verification", "crossVerification"] as const) {
    const record = currentNodeVerification(worktree, handoff, slot);
    if (record?.phase === "done") {
      add(withVerificationDecision({ ...card, reviewDecisions }, slot, record));
      if (slot === "verification" && record.visualCheck) {
        add(withVisualCheckDecision({ reviewDecisions }, record, record.visualCheck.verdict));
      }
    }
  }
  const verdicts = comments.filter(
    (comment) => comment.createdAt >= handoff.importedAt && reviewVerdictOf(comment),
  );
  for (const [index, comment] of verdicts.entries()) {
    const sessionKey = index === verdicts.length - 1 ? handoff.verdictSessionKey : undefined;
    add(withVerdictDecision({ ...card, reviewDecisions }, comment, sessionKey));
  }
  return reviewDecisions;
}

/**
 * Before schema 6, a node ticket's published rounds were `reviews` entries
 * inside its `automation_json` worktree. Each entry becomes its round's rows
 * and the JSON loses the field. A round that waits in review gets the rows it
 * would have by now, so its publish reads the same as one decided after the
 * move. A card that already has rows is left alone.
 */
export function migrateReviewDecisionsFromAutomationJson(db: DatabaseSync): void {
  runSqliteImmediateTransactionSync(db, () => {
    const cards = db
      .prepare(
        `SELECT id, automation_json FROM workboard_cards
         WHERE (automation_json LIKE '%"reviews"%' OR automation_json LIKE '%"phase":"imported"%')
           AND id NOT IN (SELECT card_id FROM workboard_review_decisions)`,
      )
      .all();
    const verdictComments = db.prepare(
      `SELECT id, body, created_at, source FROM workboard_card_comments
       WHERE card_id = ? AND source LIKE 'agent:%' ORDER BY ordinal`,
    );
    const insert = db.prepare(
      `INSERT INTO workboard_review_decisions
         (id, card_id, ordinal, round, kind, outcome, actor, session_key, comment_id, decided_at, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const strip = db.prepare("UPDATE workboard_cards SET automation_json = ? WHERE id = ?");
    for (const card of cards) {
      const cardId = String(card.id);
      // SAFETY: insertCard serialized automation_json as a normalized WorkboardAutomation, whose
      // worktree held the published rounds as `reviews` before schema 6.
      const automation = JSON.parse(String(card.automation_json)) as WorkboardAutomation & {
        target?: { worktree?: { reviews?: PublishedReviewRound[] } };
      };
      const worktree = automation.target?.worktree;
      if (!automation.target || !worktree) {
        continue;
      }
      const { reviews, ...rest } = worktree;
      const published = (reviews ?? []).flatMap((entry) =>
        publishedRoundDecisions(entry, worktree.rework?.round ?? 0),
      );
      const comments = verdictComments.all(cardId).map((comment) => ({
        id: String(comment.id),
        body: String(comment.body),
        createdAt: Number(comment.created_at),
        // SAFETY: the query selects agent sources only.
        source: String(comment.source) as `agent:${string}`,
      }));
      const rows =
        withImportedRoundDecisions(
          { metadata: { automation }, reviewDecisions: published },
          comments,
        ) ?? [];
      for (const [ordinal, row] of rows.entries()) {
        insert.run(
          row.id,
          cardId,
          ordinal,
          row.round,
          row.kind,
          row.outcome,
          row.actor,
          row.sessionKey ?? null,
          row.commentId ?? null,
          row.decidedAt ?? null,
          reviewDecisionDetailJson(row),
        );
      }
      if (reviews !== undefined) {
        strip.run(
          JSON.stringify({ ...automation, target: { ...automation.target, worktree: rest } }),
          cardId,
        );
      }
    }
  });
}

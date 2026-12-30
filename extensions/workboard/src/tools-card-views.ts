import type { WorkboardCard } from "@openclaw/workboard-contract";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { redactCard } from "./card-redaction.js";
import { workboardCardStage } from "./card-stage.js";

// Any comment after the operator's answers it: an agent's, a verdict, a research result.
export function operatorCommentUnanswered(card: WorkboardCard): boolean {
  return card.metadata?.comments?.at(-1)?.source === "operator";
}

/** `startHeld` says the deploy's start hold is on (see `workboardCardStage`). */
export function summarizeCard(card: WorkboardCard, startHeld: boolean) {
  return {
    id: card.id,
    title: card.title,
    status: card.status,
    priority: card.priority,
    labels: card.labels,
    kind: card.kind ?? "task",
    agentId: card.agentId,
    tenant: card.metadata?.automation?.tenant,
    boardId: card.metadata?.automation?.boardId ?? "default",
    parents: card.metadata?.links
      ?.filter((link) => link.type === "parent" && link.targetCardId)
      .map((link) => link.targetCardId),
    children: card.metadata?.links
      ?.filter((link) => link.type === "child" && link.targetCardId)
      .map((link) => link.targetCardId),
    claim: card.metadata?.claim
      ? {
          ownerId: card.metadata.claim.ownerId,
          claimedAt: card.metadata.claim.claimedAt,
          lastHeartbeatAt: card.metadata.claim.lastHeartbeatAt,
          expiresAt: card.metadata.claim.expiresAt,
        }
      : undefined,
    // Kind and severity only: stale diagnostics alone pushed the factory board's list past what
    // the event check's model receives. workboard_read keeps the full detail.
    diagnostics: card.metadata?.diagnostics?.map(({ kind, severity }) => ({ kind, severity })),
    archivedAt: card.metadata?.archivedAt,
    stage: workboardCardStage(card, Date.now(), startHeld),
    // The event check counts these against the board's agentStarts perDay without a read per card.
    agentStart: card.metadata?.automation?.agentStart,
    operatorCommentUnanswered: operatorCommentUnanswered(card) || undefined,
    updatedAt: card.updatedAt,
  };
}

/**
 * Full comment bodies a `workboard_read` returns, newest first. Agent tool
 * results are cut at 16k-64k characters by model context, and a long-lived
 * card's comments alone reach 40k, which hid the handoff behind them. The
 * budget keeps the latest questions round whole; older comments go out as
 * stubs with their first line, which `commentIds` reads in full.
 */
const READ_COMMENT_BODY_BUDGET_CHARS = 12_000;
const OMITTED_COMMENT_FIRST_LINE_CHARS = 160;

function commentFirstLine(body: string): string {
  const line = body.split("\n", 1)[0] ?? "";
  return line.length <= OMITTED_COMMENT_FIRST_LINE_CHARS
    ? line
    : `${truncateUtf16Safe(line, OMITTED_COMMENT_FIRST_LINE_CHARS - 1)}…`;
}

/**
 * The card as an agent reads it: derived `stage` first, the automation record
 * ahead of the comments, comments bounded to the newest that fit the budget,
 * and the worker context, which repeats the notes, last. A truncated result
 * then loses the redundant tail, not the state the agent decides on.
 */
export function agentReadPayload(card: WorkboardCard, workerContext: string, startHeld: boolean) {
  const redacted = redactCard(card);
  const comments = redacted.metadata?.comments ?? [];
  let kept = 0;
  let chars = 0;
  for (const comment of comments.toReversed()) {
    chars += comment.body.length;
    if (kept > 0 && chars > READ_COMMENT_BODY_BUDGET_CHARS) {
      break;
    }
    kept += 1;
  }
  const omitted = comments.slice(0, comments.length - kept);
  const { automation, comments: _comments, ...rest } = redacted.metadata ?? {};
  const metadata = redacted.metadata && {
    ...(automation ? { automation } : {}),
    ...rest,
    ...(redacted.metadata.comments ? { comments: comments.slice(omitted.length) } : {}),
  };
  return {
    stage: workboardCardStage(card, Date.now(), startHeld),
    ...(omitted.length
      ? {
          omittedComments: omitted.map((comment) => ({
            id: comment.id,
            createdAt: comment.createdAt,
            firstLine: commentFirstLine(comment.body),
            chars: comment.body.length,
          })),
        }
      : {}),
    card: { ...redacted, ...(metadata ? { metadata } : {}) },
    workerContext,
  };
}

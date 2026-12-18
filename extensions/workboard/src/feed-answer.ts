import type { WorkboardCard, WorkboardComment } from "@openclaw/workboard-contract";
import { asRecord, readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { HIDDEN_VERDICT_NOTICE } from "./card-redaction.js";
import { reviewVerdictOf } from "./review-readiness.js";
import { cardBoardId } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

/** A thread answer that runs longer than this is reported as failed. */
export const FEED_ANSWER_TIMEOUT_MS = 5 * 60_000;
const RECENT_COMMENTS = 5;
const COMMENT_CHARS = 600;

/** One session per card, so the agent remembers the thread's earlier exchange. */
export function feedAnswerSessionKey(agentId: string, cardId: string): string {
  return `agent:${agentId}:workboard-thread:${cardId}`;
}

/**
 * Whether the tool call comes from the board feed's agent answering the
 * operator in this card's own thread. Its moves count as the operator's: that
 * session runs only on the operator's reply there.
 */
export async function answersOperatorInThread(
  store: Pick<WorkboardStore, "get" | "listBoards">,
  context: { agentId?: string; sessionKey?: string } | undefined,
  cardId: string,
): Promise<boolean> {
  const agentId = context?.agentId;
  if (!agentId || context?.sessionKey !== feedAnswerSessionKey(agentId, cardId)) {
    return false;
  }
  const card = await store.get(cardId);
  const board = card
    ? (await store.listBoards()).boards.find((entry) => entry.id === cardBoardId(card))
    : undefined;
  return board?.orchestration?.feed?.agentId === agentId;
}

function trimmed(text: string): string {
  const flat = text.trim();
  return flat.length > COMMENT_CHARS ? `${flat.slice(0, COMMENT_CHARS)}…` : flat;
}

function commentLine(comment: WorkboardComment): string {
  return `- ${comment.source ?? "board"}: ${trimmed(comment.body)}`;
}

/**
 * The operator's messages the agent has not answered yet: those after
 * `throughId`, the last one an earlier turn of the same run of turns included,
 * else after the agent's last comment. An answer can land after a message
 * sent while it was being written, so position alone would skip that message.
 */
export function unansweredOperatorComments(
  card: WorkboardCard,
  agentId: string,
  throughId?: string,
): WorkboardComment[] {
  const comments = card.metadata?.comments ?? [];
  const through = throughId ? comments.findIndex((comment) => comment.id === throughId) : -1;
  const from =
    through >= 0
      ? through
      : comments.findLastIndex((comment) => comment.source === `agent:${agentId}`);
  return comments.slice(from + 1).filter((comment) => comment.source === "operator");
}

/** The text of the session's last assistant message, or undefined for none or NO_REPLY. */
export function finalAssistantText(messages: readonly unknown[]): string | undefined {
  const last = messages.map(asRecord).findLast((message) => message.role === "assistant");
  const content = last?.content;
  const text = (
    Array.isArray(content)
      ? content
          .map(asRecord)
          .filter((part) => part.type === "text")
          .map((part) => readStringValue(part.text) ?? "")
          .join("")
      : (readStringValue(content) ?? "")
  ).trim();
  return text && text !== "NO_REPLY" ? text : undefined;
}

/**
 * The turn message: the card's state, the unanswered messages, and the rules
 * of the thread. `card` is the operator's view, so a verdict the operator has
 * not decided on yet stays hidden from the agent that talks to them.
 */
export function buildFeedAnswerMessage(params: {
  card: WorkboardCard;
  boardId: string;
  unanswered: readonly WorkboardComment[];
}): string {
  const { card, unanswered } = params;
  const comments = card.metadata?.comments ?? [];
  const verdict = comments.findLast(
    (comment) =>
      reviewVerdictOf(comment) !== undefined ||
      (comment.source?.startsWith("agent:") && comment.body === HIDDEN_VERDICT_NOTICE),
  );
  return [
    `The operator wrote in the chat thread of Workboard card ${card.id} on board ${params.boardId}.`,
    "",
    "## Card",
    `Title: ${card.title}`,
    `Status: ${card.status}`,
    `Labels: ${card.labels?.length ? card.labels.join(", ") : "none"}`,
    `Last review verdict: ${verdict ? trimmed(verdict.body) : "none yet"}`,
    "",
    "## Recent comments",
    ...(comments.length ? comments.slice(-RECENT_COMMENTS).map(commentLine) : ["none"]),
    "",
    "## The operator's messages to answer",
    ...unanswered.map(commentLine),
    "",
    "## How to answer",
    "- Your final reply is your answer: Workboard posts it on the card as your comment, and the thread shows it. Keep it short and plain. Do not answer with workboard_comment.",
    "- Act on a clear instruction with your Workboard tools: rework (move to todo; give the operator's reason in your answer), hold or block, unblock, priority, labels. Ask back when the instruction is unclear.",
    "- Your moves on this card count as the operator's own: moving a round in review to todo publishes its draft PR and starts the rework, and moving it to done accepts it and may merge its PR.",
    '- Accept (move to done) only after a yes: ask in one line naming the round and end with "Reply yes." Move to done only when that question is your newest comment, the operator\'s next message says yes, and the round it names is still in review; otherwise ask again. A verdict alone is never their decision.',
    "- Class changes are the operator's: answer that they change the class on the card in the Control UI.",
    "- A hidden verdict or verification stays hidden until the operator decides the round. Never look it up, guess it, or tell the operator what it says.",
    "- Start the card with workboard_start when the operator asks. The board's agent start grant and its daily limit decide; on a refusal, say which limit it named and point to the Control UI.",
    "- Never interrupt a running round on your own, and leave a card another agent has claimed unchanged. Say the round is running and that you act on the instruction when it ends; the worker reads card comments in its next round.",
    '- When the operator replies "stop", stop the running round with workboard_stop and say so in your answer.',
    "- This conversation is recorded on the card. Do not edit MEMORY.md for it.",
  ].join("\n");
}

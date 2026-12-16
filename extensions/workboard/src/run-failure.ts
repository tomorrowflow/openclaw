import type { WorkboardCard } from "@openclaw/workboard-contract";
import { parseProviderUsageLimit } from "openclaw/plugin-sdk/provider-usage-limit";
import { formatUsageLimitReset, nodeTicketStartRequestPatch } from "./node-ticket-start-queue.js";
import { appendComment } from "./store-card-helpers.js";
import { isWorkboardNodeTicket } from "./store-constants.js";
import type { WorkboardOwnedCardPatch } from "./store-inputs.js";

// Retry this long after a usage limit whose message names no reset time.
const USAGE_LIMIT_RETRY_MS = 30 * 60 * 1000;
// The Gateway node registry's errors for a node that dropped mid-invoke or was not connected.
const NODE_GONE = /\bnode (?:disconnected|not connected)\b/;

/** Why a run failed, from the error its agent_end reported. */
type RunFailure =
  | { kind: "usage_limit"; resetsAt: number; message: string }
  | { kind: "error"; message: string };

function classifyRunFailure(message: string, now: number): RunFailure {
  const limit = parseProviderUsageLimit(message, now);
  return limit
    ? { kind: "usage_limit", resetsAt: limit.resetsAt ?? now + USAGE_LIMIT_RETRY_MS, message }
    : { kind: "error", message };
}

/**
 * Queues a blocked node ticket again once when its node went away, as when a
 * deploy restarts the node: the run never reported, so the round runs again
 * in the worktree it left. Only the first failure since the card's last run
 * that ended well retries, so a round that keeps losing its node stays
 * blocked. The queue holds the retry until the node is connected.
 */
export function nodeGoneRetryPatch(
  card: WorkboardCard,
  error: string,
  now: number,
): WorkboardOwnedCardPatch | undefined {
  const nodeId = card.metadata?.automation?.target?.nodeId;
  if (
    card.status !== "blocked" ||
    !nodeId ||
    !isWorkboardNodeTicket(card) ||
    !NODE_GONE.test(error) ||
    (card.metadata?.failureCount ?? 0) > 1
  ) {
    return undefined;
  }
  return nodeTicketStartRequestPatch(
    { ...card, status: "todo", metadata: { ...card.metadata, claim: undefined } },
    { requestedAt: now, source: "node_gone_retry" },
    () =>
      `Node ${nodeId} went away before this round reported (${error}). This ticket is queued again once; it starts when the node is connected.`,
    now,
  );
}

/**
 * What a card blocked by its run's failure still needs once that run's error
 * is on its attempt. The lifecycle block and the agent_end that carries the
 * error arrive in either order, so both writes ask; a comment written with or
 * after the block means a reason already explains it. A node ticket whose
 * login hit a usage limit goes back to todo, queued until the reset; one whose
 * node went away is queued once more ({@link nodeGoneRetryPatch}); any other
 * failure leaves its error as the block's comment.
 */
export function runFailurePatch(
  card: WorkboardCard,
  now: number,
): WorkboardOwnedCardPatch | undefined {
  const attempt = card.metadata?.attempts?.at(-1);
  const endedAt = attempt?.endedAt;
  if (
    card.status !== "blocked" ||
    attempt?.status !== "blocked" ||
    !attempt.error ||
    endedAt === undefined ||
    card.metadata?.comments?.some((comment) => comment.createdAt >= endedAt)
  ) {
    return undefined;
  }
  const failure = classifyRunFailure(attempt.error, now);
  const nodeId = card.metadata?.automation?.target?.nodeId;
  const requeue =
    failure.kind === "usage_limit" && nodeId && isWorkboardNodeTicket(card)
      ? nodeTicketStartRequestPatch(
          { ...card, status: "todo", metadata: { ...card.metadata, claim: undefined } },
          { requestedAt: now, source: "usage_limit_retry", usageLimitResetsAt: failure.resetsAt },
          () =>
            `The agent's model account hit its usage limit on node ${nodeId} (${failure.message}). This ticket is queued again. It starts on the agent's next model account when one is free; otherwise it starts after the reset at ${formatUsageLimitReset(failure.resetsAt)}, and no other node ticket of its agent on that model starts until then.`,
          now,
        )
      : nodeGoneRetryPatch(card, failure.message, now);
  return (
    requeue ?? {
      metadata: {
        ...card.metadata,
        comments: appendComment(card.metadata?.comments, `The run failed: ${failure.message}`, now),
      },
    }
  );
}

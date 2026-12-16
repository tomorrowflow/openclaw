/**
 * Who asked for a queued start: the operator's Start, an agent's start within
 * its board's `agentStarts` ceiling, a reviewed rework or answer reopen, a
 * scheduled pass that waits on parent PRs, overlapping tickets, or its
 * agent's Claude accounts, a run that hit its provider's usage limit, or a
 * round whose node went away before it reported (`node_gone_retry`).
 * `migrated` marks a request recorded before requests named their source.
 */
export const WORKBOARD_START_REQUEST_SOURCES = [
  "operator",
  "agent",
  "reopen",
  "merge_wait",
  "usage_limit_retry",
  "node_gone_retry",
  "migrated",
] as const;
export type WorkboardStartRequestSource = (typeof WORKBOARD_START_REQUEST_SOURCES)[number];

/**
 * A node ticket's start that has to wait: its parents were not done, its
 * slot was full, or its agent's Claude accounts are not free for its model.
 * It is the open row of the store's start request table, read onto the card; the
 * card loses it once it leaves todo or ready, is claimed, or is archived.
 * Queued tickets start oldest first as parents finish and slots free.
 * `usageLimitResetsAt` is when that limit resets; until then no node ticket
 * of the ticket's agent on its model starts, on any node.
 */
export type WorkboardStartRequest = {
  requestedAt: number;
  source: WorkboardStartRequestSource;
  usageLimitResetsAt?: number;
};

import type { WorkboardCard } from "@openclaw/workboard-contract";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi } from "../api.js";
import { cardRunId, cardSessionKey } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

export type NodeTicketStopGateway = Pick<OpenClawPluginApi["runtime"]["gateway"], "request">;

/**
 * The operator's stop of a running node ticket: records the stop, aborts the
 * ticket session, and settles the card back to todo. The stop is recorded
 * before the abort so the run's end reads as a stop, not a failure.
 */
export async function stopNodeTicket(
  store: WorkboardStore,
  gateway: NodeTicketStopGateway,
  id: string,
  expectedUpdatedAt?: number,
): Promise<WorkboardCard> {
  const requested = await store.nodeTicketStop(id, { action: "request", expectedUpdatedAt });
  // Another stop is already in flight; its abort and settle own the card.
  if (!requested.updated) {
    return requested.card;
  }
  const sessionKey = cardSessionKey(requested.card);
  const runId = cardRunId(requested.card);
  const abort = async (abortParams: Record<string, unknown>) => {
    const result = await gateway.request("chat.abort", abortParams, {
      scopes: ["operator.write"],
    });
    return (
      isRecord(result) &&
      (result.aborted === true || (Array.isArray(result.runIds) && result.runIds.length > 0))
    );
  };
  let aborted: boolean;
  try {
    // A stale card run id aborts nothing; retry session-wide before giving up.
    aborted =
      (await abort({ sessionKey, ...(runId ? { runId } : {}) })) ||
      (runId !== undefined && (await abort({ sessionKey })));
  } catch (error) {
    await store.nodeTicketStop(id, { action: "settle", aborted: false });
    throw error;
  }
  const { card } = await store.nodeTicketStop(id, { action: "settle", aborted });
  // The run's end may have settled the stop before the abort found nothing to abort.
  const stopped =
    card.status === "todo" &&
    card.metadata?.automation?.target?.worktree?.stopRequestedAt !== undefined;
  if (!aborted && !stopped) {
    throw new Error("The ticket session had no active run to stop; refresh the card.");
  }
  return card;
}

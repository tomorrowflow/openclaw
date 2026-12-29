import { AsyncResource } from "node:async_hooks";
import type { WorkboardCard } from "@openclaw/workboard-contract";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import { turnEndContextTokens } from "./agent-end-context.js";
import {
  cleanupWorkboardCardWorktree,
  isWorkboardWorktreeCleanupCandidate,
  type WorkboardWorktreeCleanupRuntime,
} from "./dispatcher-workspace.js";
import { isWorkboardCardStarting } from "./dispatcher.js";
import type {
  WorkboardLifecycleSession,
  WorkboardLifecycleSessionReadOptions,
  WorkboardLifecycleSessionReader,
  WorkboardLifecycleSessionSnapshot,
  WorkboardLifecycleSweep,
} from "./lifecycle-sessions.js";
import type { WorkboardNodeTicketHandoffs } from "./node-ticket-handoff.js";
import { applyNodeTicketReport, nodeTicketIdleVerdict, nodeTicketTarget } from "./node-ticket.js";
import {
  sessionProvesPreparedAcceptance,
  workboardCardMatchesLifecycleLink,
  workboardCardSessionLookupKey,
  workboardCardTakesEndedRunReport,
} from "./session-link.js";
import { cardRunId, cardSessionKey, latestRunningAttempt } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

const WORKBOARD_LIFECYCLE_SWEEP_MS = 60_000;
const WORKBOARD_STALE_SESSION_MS = 30 * 60 * 1000;
// A start this process prepared settles its own launch, accepted or failed;
// past this a start that never settled is failed like one a restart cut off.
const WORKBOARD_PREPARED_LAUNCH_GRACE_MS = 10 * 60 * 1000;
// 100ms doubling through 1.6s: about 3.1s of re-reads, well short of the 60s sweep.
const AGENT_END_RETRY_MAX_DELAY_MS = 1_600;
const WORKBOARD_WORKTREE_CLEANUP_SWEEP_LIMIT = 32;
// Prepared hook generations share the active service reader, never a worker's
// caller authority. Gateway restart clears both readiness and that reader.
const workboardLifecycleGatewayState = resolveGlobalSingleton<{
  ready: boolean;
  abortSignal?: AbortSignal;
  readSessions?: WorkboardLifecycleSessionReader;
}>(
  Symbol.for("openclaw.workboard.lifecycleGatewayState"),
  () => ({ ready: false }),
  (state) => {
    state.ready = false;
    state.abortSignal = undefined;
    state.readSessions = undefined;
  },
);

type WorkboardLifecycleSync = Parameters<WorkboardStore["syncLifecycle"]>[1];
type WorkboardLifecycleObservation = Partial<
  Pick<WorkboardLifecycleSync, "sourceUpdatedAt" | "stale">
> & {
  state: keyof typeof LIFECYCLE_TARGETS;
};

type WorkboardLifecycleMatchHandler = (input: {
  cards: readonly WorkboardCard[];
  sessionKey?: string;
}) => Promise<void>;

type WorkboardAgentEndEvent = {
  runId?: string;
  success: boolean;
  error?: string;
  messages?: unknown[];
  durationMs?: number;
};
type WorkboardAgentEndContext = { runId?: string; sessionKey?: string };

type WorkboardLifecycleService = OpenClawPluginService & {
  stop: () => void;
  /** Runs pending node handoffs soon, outside the caller's request authority. */
  scheduleNodeHandoffs: () => void;
  onGatewayStart: (abortSignal?: AbortSignal) => void;
  onGatewayStop: () => void;
  readSessions: WorkboardLifecycleSessionReader;
  onAgentEnd: (event: WorkboardAgentEndEvent, context: WorkboardAgentEndContext) => Promise<void>;
};

function needsWorkboardLifecycleReconciliation(card: WorkboardCard, now: number): boolean {
  if (card.metadata?.archivedAt) {
    return false;
  }
  const claim = card.metadata?.claim;
  const settled = card.status === "review" || card.status === "blocked" || card.status === "done";
  return Boolean(
    (!settled && (card.sessionKey || card.runId || card.execution)) ||
    card.status === "running" ||
    card.execution?.status === "running" ||
    latestRunningAttempt(card) ||
    card.metadata?.automation?.launch?.phase === "prepared" ||
    (claim && (!claim.expiresAt || claim.expiresAt > now)) ||
    card.metadata?.stale,
  );
}

const LIFECYCLE_TARGETS = {
  running: { targetStatus: "running", executionStatus: "running" },
  succeeded: { targetStatus: "review", executionStatus: "review" },
  turnEnded: { targetStatus: "review", executionStatus: "review", turnEnded: true },
  failed: { targetStatus: "blocked", executionStatus: "blocked" },
  idle: { targetStatus: undefined, executionStatus: "idle" },
  stale: { targetStatus: "running", executionStatus: "running" },
} as const satisfies Record<
  string,
  Pick<WorkboardLifecycleSync, "targetStatus" | "executionStatus" | "turnEnded">
>;

async function syncWorkboardLifecycleEvent(params: {
  store: WorkboardStore;
  source: { sessionKey?: string; runId?: string; startedAt?: number };
  observation: WorkboardLifecycleObservation;
  now: number;
  onMatched?: WorkboardLifecycleMatchHandler;
}): Promise<{ cards: readonly WorkboardCard[]; count: number }> {
  const cards = (
    await params.store.list(
      params.source.sessionKey || params.source.runId
        ? {
            ...(params.source.sessionKey ? { sessionKey: params.source.sessionKey } : {}),
            ...(params.source.runId ? { runId: params.source.runId } : {}),
          }
        : {},
    )
  ).filter(
    (card) => !card.metadata?.archivedAt && workboardCardMatchesLifecycleLink(card, params.source),
  );
  const updates = Promise.all(
    cards.map(async (card) => {
      return await params.store.syncLifecycle(card.id, {
        ...LIFECYCLE_TARGETS[params.observation.state],
        sourceUpdatedAt: params.observation.sourceUpdatedAt,
        stale: params.observation.stale,
        now: params.now,
        ...(params.source.sessionKey
          ? {
              association: {
                ...(cardSessionKey(card) ? { expectedSessionKey: cardSessionKey(card) } : {}),
                ...(cardRunId(card) ? { expectedRunId: cardRunId(card) } : {}),
                sessionKey: params.source.sessionKey,
                ...(params.source.runId ? { runId: params.source.runId } : {}),
                acceptedAt: params.observation.sourceUpdatedAt ?? params.now,
              },
            }
          : {}),
      });
    }),
  );
  await Promise.all([
    updates,
    params.onMatched?.({
      cards,
      ...(params.source.sessionKey ? { sessionKey: params.source.sessionKey } : {}),
    }),
  ]);
  return { cards, count: (await updates).filter(Boolean).length };
}

export async function syncWorkboardSubagentEnded(params: {
  store: WorkboardStore;
  requesterSessionKey?: string;
  runtime?: {
    worktrees: WorkboardWorktreeCleanupRuntime;
    subagent: Pick<OpenClawPluginApi["runtime"]["subagent"], "waitForRun">;
  };
  event: {
    targetSessionKey: string;
    runId?: string;
    endedAt?: number;
    outcome?: "ok" | "error" | "timeout" | "killed" | "reset" | "deleted";
  };
  now?: number;
  onMatched?: WorkboardLifecycleMatchHandler;
}): Promise<number> {
  const now = params.now ?? Date.now();
  const synced = await syncWorkboardLifecycleEvent({
    store: params.store,
    source: { sessionKey: params.event.targetSessionKey, runId: params.event.runId },
    observation: {
      state:
        params.event.outcome !== "ok"
          ? "failed"
          : params.requesterSessionKey === params.event.targetSessionKey
            ? "turnEnded"
            : "succeeded",
      sourceUpdatedAt: params.event.endedAt ?? now,
    },
    now,
    ...(params.onMatched ? { onMatched: params.onMatched } : {}),
  });
  if (params.runtime) {
    for (const matched of synced.cards) {
      const card = await params.store.get(matched.id);
      if (card && isWorkboardWorktreeCleanupCandidate(card)) {
        if (params.event.runId) {
          await params.runtime.subagent.waitForRun({ runId: params.event.runId });
        }
        await cleanupWorkboardCardWorktree({
          store: params.store,
          worktrees: params.runtime.worktrees,
          card,
        });
      }
    }
  }
  return synced.count;
}

export async function syncWorkboardAgentEnded(params: {
  store: WorkboardStore;
  event: WorkboardAgentEndEvent;
  context: WorkboardAgentEndContext;
  now?: number;
  allowIdleRunningTerminal?: boolean;
  readSessions: (
    options: WorkboardLifecycleSessionReadOptions,
  ) => Promise<WorkboardLifecycleSessionSnapshot>;
  onMatched?: WorkboardLifecycleMatchHandler;
  /** Called when the linked session has not finished yet, so a later read may settle it. */
  onSessionActive?: () => void;
}): Promise<number> {
  const now = params.now ?? Date.now();
  // The run's start fences it from rounds claimed after it began.
  const runStartedAt =
    params.event.durationMs === undefined ? undefined : now - params.event.durationMs;
  const source = {
    sessionKey: params.context.sessionKey,
    runId: params.event.runId ?? params.context.runId,
    ...(runStartedAt === undefined ? {} : { startedAt: runStartedAt }),
  };
  // An attempt can finish before fallback settles, even with success=true.
  // Only the session owner can establish the run's terminal outcome.
  const sessionKey = params.context.sessionKey;
  const snapshot = sessionKey ? await params.readSessions({ sessionKey }) : undefined;
  const session = snapshot?.sessions.find((entry) => entry.key === sessionKey);
  const linked = (await params.store.list()).filter(
    (card) => !card.metadata?.archivedAt && workboardCardTakesEndedRunReport(card, source),
  );
  // A retry only settles a session that outlived its hook. The hook already mapped
  // a running node ticket's report, so applying it again would repeat the round,
  // and the sweep's idle verdict covers a session that then stays idle.
  const mapped = linked.some((card) => card.status === "running" && nodeTicketTarget(card));
  if (params.allowIdleRunningTerminal && mapped) {
    return 0;
  }
  const observation = !session
    ? undefined
    : params.allowIdleRunningTerminal &&
        session.status === "running" &&
        session.hasActiveRun === false
      ? {
          state: params.event.success ? ("turnEnded" as const) : ("failed" as const),
          sourceUpdatedAt: session.updatedAt ?? now,
        }
      : lifecycleFromSession(session, now);
  const terminal =
    observation?.state === "succeeded" ||
    observation?.state === "turnEnded" ||
    observation?.state === "failed";
  // Node tickets report through their final message, not Workboard tools: a
  // block holds, and a done report leaves the card running with a pending
  // handoff that only the bundle import moves to review. The report exists
  // only in this message, so a successful attempt maps it even before the
  // session settles; a failed one waits while fallback may still continue,
  // and the sweep blocks the card if the session then stays idle.
  let nodeTicket = false;
  const reported: WorkboardCard[] = [];
  for (const card of linked) {
    if (card.status === "running" && nodeTicketTarget(card)) {
      nodeTicket = true;
      if (terminal || params.event.success) {
        await applyNodeTicketReport({
          store: params.store,
          card,
          messages: params.event.messages ?? [],
          success: params.event.success,
          // Only a failed session's lifecycle write blocks the card after the
          // report, and it skips a stalled-turn retry's new run id.
          ...(observation?.state === "failed" && workboardCardMatchesLifecycleLink(card, source)
            ? { error: params.event.error }
            : {}),
        });
        const current = await params.store.get(card.id);
        if (current && current.status !== "running") {
          reported.push(current);
        }
      }
    }
  }
  let count = 0;
  let cards: readonly WorkboardCard[] = linked;
  if (observation && terminal) {
    const synced = await syncWorkboardLifecycleEvent({
      store: params.store,
      source,
      // A node ticket's report already settled its card. Dating the observation
      // at this hook, before the report's writes, keeps it from overriding them.
      observation: nodeTicket
        ? {
            ...observation,
            state:
              observation.state === "succeeded" || observation.state === "turnEnded"
                ? "idle"
                : observation.state,
            sourceUpdatedAt: now,
          }
        : observation,
      now,
      ...(params.onMatched ? { onMatched: params.onMatched } : {}),
    });
    count = synced.count;
    cards = synced.cards;
  } else if (reported.length > 0) {
    // The report settled its card (questions or a block) while the session was
    // still finishing, so no lifecycle write wakes the board automation.
    await params.onMatched?.({
      cards: reported,
      ...(source.sessionKey ? { sessionKey: source.sessionKey } : {}),
    });
  }
  if (observation && !terminal) {
    params.onSessionActive?.();
  }
  // After any lifecycle write, which gives a session-linked attempt its run id.
  // A failed run's error (a provider quota, an auth refusal) is the only record of
  // why its card blocked, so the store turns it into the block's comment.
  const contextTokens = turnEndContextTokens(params.event.messages ?? []);
  const error = params.event.success ? undefined : params.event.error;
  if (source.runId && (contextTokens !== undefined || error)) {
    for (const card of cards) {
      await params.store.recordAttemptEnd(card.id, source.runId, { contextTokens, error });
    }
  }
  return count;
}

function lifecycleFromSession(
  session: WorkboardLifecycleSession,
  now: number,
): WorkboardLifecycleObservation {
  const sourceUpdatedAt = session.updatedAt;
  if (
    session.status === "running" &&
    session.hasActiveRun === false &&
    sourceUpdatedAt !== undefined &&
    now - sourceUpdatedAt >= WORKBOARD_STALE_SESSION_MS
  ) {
    return {
      state: "stale",
      sourceUpdatedAt,
      stale: {
        detectedAt: now,
        lastSessionUpdatedAt: sourceUpdatedAt,
        reason: "Linked session has not reported recent activity.",
      },
    };
  }
  if (session.hasActiveRun === true || session.status === "running") {
    return { state: "running", sourceUpdatedAt };
  }
  if (
    session.abortedLastRun ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  ) {
    return { state: "failed", sourceUpdatedAt };
  }
  if (session.status === "done") {
    return { state: "turnEnded", sourceUpdatedAt };
  }
  return { state: "idle", sourceUpdatedAt };
}

function matchSession({ sessions, complete }: WorkboardLifecycleSessionSnapshot, key: string) {
  if (!complete) {
    return null;
  }
  const exact = sessions.find((entry) => entry.key === key);
  if (exact || !key.startsWith("subagent:workboard-")) {
    return exact;
  }
  const candidates = sessions.filter((entry) => entry.key.endsWith(`:${key}`));
  return candidates.length > 1 ? null : candidates[0];
}

function sessionLifecycleInput(
  card: WorkboardCard,
  session: WorkboardLifecycleSession,
  now: number,
  acceptedAt = session.updatedAt,
): WorkboardLifecycleSync {
  const observation = lifecycleFromSession(session, now);
  return {
    ...LIFECYCLE_TARGETS[observation.state],
    sourceUpdatedAt: observation.sourceUpdatedAt,
    stale: observation.stale,
    now,
    association: {
      expectedSessionKey: cardSessionKey(card),
      expectedRunId: cardRunId(card),
      sessionKey: session.key,
      acceptedAt,
    },
  };
}

export function createWorkboardLifecycleService(params: {
  store: WorkboardStore;
  worktrees?: WorkboardWorktreeCleanupRuntime;
  nodeHandoffs?: WorkboardNodeTicketHandoffs;
  readSessions: (
    options: WorkboardLifecycleSessionReadOptions,
  ) => Promise<WorkboardLifecycleSessionSnapshot>;
  onMatched?: WorkboardLifecycleMatchHandler;
}): WorkboardLifecycleService {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let begin: (() => void) | undefined;
  let handleAgentEnd:
    | ((event: WorkboardAgentEndEvent, context: WorkboardAgentEndContext) => Promise<void>)
    | undefined;
  const agentEndRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  let removeDrainListener: (() => void) | undefined;
  let cleanupCursor = 0;
  let scheduleNodeHandoffs: (() => void) | undefined;
  let serviceReader: WorkboardLifecycleSessionReader | undefined;
  let readTerminalSession: WorkboardStore["readTerminalSession"];
  const cleanupWorktrees = async (
    cards: readonly WorkboardCard[],
    warn: (message: string) => void,
  ) => {
    if (!params.worktrees) {
      return;
    }
    const candidates = cards.filter(isWorkboardWorktreeCleanupCandidate);
    const start = cleanupCursor % Math.max(candidates.length, 1);
    const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
    const batch = rotated.slice(0, WORKBOARD_WORKTREE_CLEANUP_SWEEP_LIMIT);
    cleanupCursor = candidates.length === 0 ? 0 : (start + batch.length) % candidates.length;
    for (const card of batch) {
      try {
        await cleanupWorkboardCardWorktree({
          store: params.store,
          worktrees: params.worktrees,
          card,
        });
      } catch (error) {
        warn(`workboard worktree cleanup failed for card ${card.id}: ${String(error)}`);
      }
    }
  };
  let removeChangeListener: (() => void) | undefined;
  const stop = () => {
    if (params.store.readTerminalSession === readTerminalSession) {
      params.store.readTerminalSession = undefined;
    }
    scheduleNodeHandoffs = undefined;
    removeChangeListener?.();
    removeChangeListener = undefined;
    if (workboardLifecycleGatewayState.readSessions === serviceReader) {
      workboardLifecycleGatewayState.readSessions = undefined;
    }
    serviceReader = undefined;
    removeDrainListener?.();
    removeDrainListener = undefined;
    generation += 1;
    begin = undefined;
    handleAgentEnd = undefined;
    for (const retryTimer of agentEndRetryTimers) {
      clearTimeout(retryTimer);
    }
    agentEndRetryTimers.clear();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const onGatewayStop = () => {
    workboardLifecycleGatewayState.ready = false;
    workboardLifecycleGatewayState.abortSignal = undefined;
    stop();
  };
  const beginWhenGatewayReady = () => {
    if (!workboardLifecycleGatewayState.ready) {
      return;
    }
    removeDrainListener?.();
    const signal = workboardLifecycleGatewayState.abortSignal;
    if (signal?.aborted) {
      onGatewayStop();
      return;
    }
    signal?.addEventListener("abort", onGatewayStop, { once: true });
    removeDrainListener = () => signal?.removeEventListener("abort", onGatewayStop);
    begin?.();
  };
  return {
    id: "workboard-lifecycle-sync",
    async readSessions(options) {
      const reader = workboardLifecycleGatewayState.readSessions;
      if (!reader) {
        return { sessions: [], complete: false };
      }
      return await reader(options);
    },
    async onAgentEnd(event, context) {
      await handleAgentEnd?.(event, context);
    },
    start(ctx) {
      const owner = ++generation;
      const recoverPreparedBefore = Date.now();
      serviceReader = AsyncResource.bind(params.readSessions);
      const readSessions = serviceReader;
      workboardLifecycleGatewayState.readSessions = serviceReader;
      let begun = false;
      const { nodeHandoffs } = params;
      const scheduler = ctx.scheduler;
      const warn = (message: string) => ctx.logger.warn(message);
      // Scheduled callbacks run detached from the hook that asked for them, so
      // node requests carry the service's authority, not an ended requester's.
      scheduleNodeHandoffs =
        nodeHandoffs && scheduler
          ? () => {
              scheduler.schedule({
                id: "node-handoffs",
                delayMs: 0,
                run: () => params.store.runOperation(() => nodeHandoffs.resume(warn)),
              });
              // Not a store operation: the store's close must not wait for a long `up`.
              scheduler.schedule({
                id: "node-previews",
                delayMs: 0,
                run: () => nodeHandoffs.syncPreviews(warn, scheduler.signal),
              });
            }
          : undefined;
      // Accepting a node ticket is a plain move to done; any card change wakes
      // the handoff owner, which finds the card and opens its draft PR.
      removeChangeListener?.();
      removeChangeListener = scheduleNodeHandoffs
        ? params.store.subscribeChanges(() => scheduleNodeHandoffs?.())
        : undefined;
      const onMatched: WorkboardLifecycleMatchHandler = async (input) => {
        if (generation === owner) {
          await params.onMatched?.(input);
        }
      };
      readTerminalSession = async (card, now) => {
        const sessionKey = workboardCardSessionLookupKey(card);
        let snapshot: WorkboardLifecycleSessionSnapshot;
        try {
          snapshot = await readSessions({ sessionKey });
        } catch (error) {
          ctx.logger.warn(`Workboard could not check expired card ${card.id}: ${String(error)}`);
          return undefined;
        }
        const session = matchSession(snapshot, sessionKey);
        if (session?.updatedAt === undefined || !sessionProvesPreparedAcceptance(session)) {
          return undefined;
        }
        const input = sessionLifecycleInput(card, session, now);
        // Only the bundle import may move a node ticket to review.
        if (input.turnEnded && nodeTicketTarget(card)) {
          return undefined;
        }
        return input.turnEnded || input.targetStatus === "blocked"
          ? { input, onMatched: () => onMatched({ cards: [card], sessionKey: session.key }) }
          : undefined;
      };
      params.store.readTerminalSession = readTerminalSession;
      const reconcile = async () => {
        try {
          await params.store.runOperation(async () => {
            const cards = await params.store.list({ lifecycle: true });
            if (generation !== owner) {
              return;
            }
            const cardsByKey = new Map<string, WorkboardCard[]>();
            const now = Date.now();
            const sweep: WorkboardLifecycleSweep = {};
            for (const card of cards.filter((candidate) =>
              needsWorkboardLifecycleReconciliation(candidate, now),
            )) {
              const key = workboardCardSessionLookupKey(card);
              const group = cardsByKey.get(key) ?? [];
              group.push(card);
              cardsByKey.set(key, group);
            }
            for (const [sessionKey, linkedCards] of cardsByKey) {
              try {
                const snapshot = await readSessions({ sessionKey, sweep });
                const session = matchSession(snapshot, sessionKey);
                if (session === null) {
                  continue;
                }
                const store = params.store;
                for (const card of linkedCards) {
                  const launch = card.metadata?.automation?.launch;
                  const preparedAcceptanceAt =
                    launch?.phase === "prepared" &&
                    session &&
                    sessionProvesPreparedAcceptance(session)
                      ? session.hasActiveRun === true
                        ? Math.max(now, launch.preparedAt)
                        : session.updatedAt
                      : undefined;
                  if (
                    launch?.phase === "prepared" &&
                    (preparedAcceptanceAt === undefined || preparedAcceptanceAt < launch.preparedAt)
                  ) {
                    if (isWorkboardCardStarting(store, card.id)) {
                      continue;
                    }
                    // A launch prepared since the service started may still be inside its
                    // session create, before the session shows in the snapshot (IOS-A45,
                    // failed 3 seconds after its prepare during back-to-back starts).
                    if (
                      launch.preparedAt < recoverPreparedBefore ||
                      now - launch.preparedAt >= WORKBOARD_PREPARED_LAUNCH_GRACE_MS
                    ) {
                      await store.failPreparedLaunch(card.id, {
                        expectedLaunch: launch,
                        reason:
                          "Gateway did not accept the prepared Workboard session before restart.",
                        failedAt: now,
                      });
                    }
                    continue;
                  }
                  if (!session) {
                    continue;
                  }
                  const sessionObservation = lifecycleFromSession(session, now);
                  // Only the bundle import may move a node ticket to review; a sweep that
                  // missed the agent_end report leaves the card running so stale detection
                  // surfaces it.
                  const observation: WorkboardLifecycleObservation =
                    sessionObservation.state === "turnEnded" && nodeTicketTarget(card)
                      ? { state: "idle", sourceUpdatedAt: sessionObservation.sourceUpdatedAt }
                      : sessionObservation;
                  // A second settled observation with no report and no session activity
                  // since blocks the card. The block is terminal, so the card skips this
                  // sweep's idle write.
                  if (
                    observation.state === "idle" &&
                    nodeTicketIdleVerdict(card, observation.sourceUpdatedAt) !== undefined &&
                    (await store.settleIdleNodeTicket(card.id, observation.sourceUpdatedAt))
                  ) {
                    await onMatched({ cards: [card], sessionKey: session.key });
                    continue;
                  }
                  const input: WorkboardLifecycleSync = {
                    ...LIFECYCLE_TARGETS[observation.state],
                    sourceUpdatedAt: observation.sourceUpdatedAt,
                    stale: observation.stale,
                    now,
                    association: {
                      ...(cardSessionKey(card) ? { expectedSessionKey: cardSessionKey(card) } : {}),
                      ...(cardRunId(card) ? { expectedRunId: cardRunId(card) } : {}),
                      sessionKey: session.key,
                      ...(preparedAcceptanceAt === undefined
                        ? {}
                        : { acceptedAt: preparedAcceptanceAt }),
                    },
                  };
                  if (await store.syncLifecycle(card.id, input)) {
                    if (input.turnEnded || input.targetStatus === "blocked") {
                      await onMatched({ cards: [card], sessionKey: session.key });
                    }
                  }
                }
              } catch (error) {
                if (generation === owner) {
                  ctx.logger.warn(`workboard lifecycle sync failed: ${String(error)}`);
                }
              }
            }
            // Reconciliation can move a running worktree card to a terminal status;
            // re-read only the bounded candidate set before cleanup.
            const cleanupCards =
              cardsByKey.size > 0 ? await params.store.list({ lifecycle: true }) : cards;
            if (generation === owner) {
              await cleanupWorktrees(cleanupCards, warn);
            }
            if (generation === owner) {
              // Scheduled runs carry the plugin's own scope, which the draft PR
              // step's prepared token read requires.
              if (scheduleNodeHandoffs) {
                scheduleNodeHandoffs();
              } else {
                await params.nodeHandoffs?.resume(warn);
                // Not awaited: the store's close waits for this operation, not for a long `up`.
                void params.nodeHandoffs
                  ?.syncPreviews(warn)
                  .catch((error: unknown) =>
                    warn(`workboard review previews failed: ${String(error)}`),
                  );
              }
            }
          });
        } catch (error) {
          if (generation === owner) {
            ctx.logger.warn(`workboard lifecycle recovery failed: ${String(error)}`);
          }
        } finally {
          if (generation === owner) {
            if (timer) {
              clearTimeout(timer);
            }
            timer = setTimeout(() => void reconcile(), WORKBOARD_LIFECYCLE_SWEEP_MS);
            timer.unref?.();
          }
        }
      };
      // The run can settle its session after agent_end fires. Re-read with a short backoff
      // while the session stays active; the bounded sweep remains the backstop.
      const retryAgentEnd = AsyncResource.bind(
        (event: WorkboardAgentEndEvent, context: WorkboardAgentEndContext, delayMs = 100) => {
          const retryTimer = setTimeout(() => {
            agentEndRetryTimers.delete(retryTimer);
            if (generation !== owner) {
              return;
            }
            let sessionActive = false;
            void params.store
              .runOperation(async () => {
                const matched = await syncWorkboardAgentEnded({
                  store: params.store,
                  event,
                  context,
                  readSessions,
                  allowIdleRunningTerminal: true,
                  onMatched,
                  onSessionActive: () => {
                    sessionActive = true;
                  },
                });
                if (matched > 0) {
                  await cleanupWorktrees(await params.store.list(), (message) =>
                    ctx.logger.warn(message),
                  );
                }
              })
              .catch((error: unknown) => {
                if (generation === owner) {
                  ctx.logger.warn(`workboard agent-end retry failed: ${String(error)}`);
                }
              })
              .finally(() => {
                if (
                  sessionActive &&
                  generation === owner &&
                  delayMs < AGENT_END_RETRY_MAX_DELAY_MS
                ) {
                  retryAgentEnd(event, context, delayMs * 2);
                }
              });
          }, delayMs);
          agentEndRetryTimers.add(retryTimer);
          retryTimer.unref?.();
        },
      );
      handleAgentEnd = async (event, context) => {
        if (generation !== owner) {
          return;
        }
        const matched = await params.store.runOperation(() =>
          syncWorkboardAgentEnded({
            store: params.store,
            event,
            context,
            readSessions,
            onMatched,
          }),
        );
        if (matched === 0 && generation === owner) {
          retryAgentEnd(event, context);
        }
      };
      begin = () => {
        if (generation !== owner || begun) {
          return;
        }
        begun = true;
        void reconcile();
      };
      beginWhenGatewayReady();
    },
    stop,
    scheduleNodeHandoffs: () => scheduleNodeHandoffs?.(),
    onGatewayStart(abortSignal) {
      workboardLifecycleGatewayState.ready = true;
      workboardLifecycleGatewayState.abortSignal = abortSignal;
      beginWhenGatewayReady();
    },
    onGatewayStop,
  };
}

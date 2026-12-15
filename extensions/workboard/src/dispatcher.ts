import type {
  WorkboardCard,
  WorkboardExecution,
  WorkboardLaunchState,
} from "@openclaw/workboard-contract";
import { resolveSessionAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  isFutureDateTimestampMs,
  resolveNonNegativeIntegerOption,
} from "openclaw/plugin-sdk/number-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  assertRestrictedWorkboardTarget,
  cleanupWorkboardCardWorktree,
  materializeWorkspace,
  resolveDispatchWorkspaceAccess,
  type WorkboardWorktreeRuntime,
  type ResolveAgentWorkspaceRuntime,
} from "./dispatcher-workspace.js";
import {
  gatewayModelAccounts,
  nodeUsageLimitHolds,
  type WorkboardModelAccounts,
} from "./node-ticket-accounts.js";
import { buildNodeTicketMessage } from "./node-ticket-brief.js";
import { writeNodeProjectEnv } from "./node-ticket-project-env.js";
import {
  nodeTicketDependencyWait,
  type NodeTicketStartWait,
  nodeTicketStartWaitRefusal,
  queueMergeWaits,
  queueNodeTicketStart,
} from "./node-ticket-start-queue.js";
import {
  createNodeTicketWorktree,
  nodeTicketReopen,
  nodeTicketTarget,
  startNodeTicketSession,
  type WorkboardNodeTicketRuntime,
} from "./node-ticket.js";
import { workboardSessionKeyForCard } from "./session-link.js";
import { cardBoardId, workboardClaimRefusal } from "./store-card-helpers.js";
import {
  isWorkboardNodeTicket,
  type WorkboardNodeTicketSlot,
  type WorkboardSlotFull,
  workboardBoardOwnerSlotLimit,
  workboardCardConsumesNodeTicketSlot,
  workboardCardConsumesOwnerSlot,
  workboardCardSlotOwner,
  withWorkboardRouteTarget,
  workboardSlotPlacement,
} from "./store-constants.js";
import {
  WorkboardCardConflictError,
  WorkboardClaimAuthorityChangedError,
  WorkboardSlotFullError,
  WorkboardStore,
  type WorkboardDispatchResult,
} from "./store.js";
import {
  assertCanonicalWorkboardRootAccess,
  assertWorkboardWorkspaceSourceAccess,
  WORKBOARD_REQUIRED_WORKER_TOOLS,
  WorkboardWorkspaceOutsideRootsError,
  type WorkboardWorkspaceAccess,
} from "./workspace-access.js";

const DEFAULT_DISPATCH_MAX_STARTS = 3;
// Node tickets cannot heartbeat their claim; hold it for a whole turn instead.
const NODE_TICKET_DEFAULT_CLAIM_TTL_SECONDS = 2 * 60 * 60;

type WorkboardSubagentRuntime = Pick<PluginRuntime["subagent"], "run">;

type WorkboardDispatchStartOptions = {
  cardId?: string;
  maxStarts?: number;
  model?: string;
  provider?: string;
  ownerId?: string;
  boardId?: string;
  now?: number;
  materializeWorktree?: boolean;
  resolveAgentWorkspace?: (agentId?: string) => string;
  resolveAgentWorkspaceRuntime?: ResolveAgentWorkspaceRuntime;
  workspaceAccess?: WorkboardWorkspaceAccess;
  assertOwnerCurrent?: () => void;
  /**
   * For an exact node-ticket start: `request` queues the card while its
   * parents are not done or its slot is full instead of refusing; `drain`
   * starts only a card that is queued and keeps it queued while it still waits;
   * `probe` only reports what a queued card still waits for, changing nothing.
   */
  queue?: "request" | "drain" | "probe";
};

type WorkboardStartedRun = {
  cardId: string;
  title: string;
  sessionKey: string;
  runId: string;
  card?: WorkboardCard;
};

type WorkboardStartFailure = {
  cardId: string;
  title: string;
  error: string;
  /** The card changed between the start's read and its claim; a later start may succeed. */
  changed?: true;
};

type WorkboardDispatchAndStartResult = WorkboardDispatchResult & {
  started: WorkboardStartedRun[];
  startFailures: WorkboardStartFailure[];
  /** The exact start's card, queued because it waits on its parents or a full slot. */
  queued?: WorkboardCard;
  /** Why a queued start waits when its slot, not its dependencies, holds it. */
  queuedForSlot?: WorkboardSlotFull;
  /** What a probed queued card still waits for; none when a drain would start it now. */
  wait?: NodeTicketStartWait;
};

type WorkboardPreparedLaunch = Extract<WorkboardLaunchState, { phase: "prepared" }>;

type WorkboardDispatchStartParams = {
  store: WorkboardStore;
  subagent: WorkboardSubagentRuntime;
  worktrees?: WorkboardWorktreeRuntime;
  /** Gateway access for cards whose execution target is a paired node. */
  nodeTickets?: WorkboardNodeTicketRuntime;
  /** Which agents the Gateway can still run on another model account. */
  modelAccounts?: WorkboardModelAccounts;
  options?: WorkboardDispatchStartOptions;
};

const pendingWorkboardDispatches = new WeakMap<WorkboardStore, Promise<void>>();

function cardHasActiveClaim(card: WorkboardCard, now: number): boolean {
  const claim = card.metadata?.claim;
  return Boolean(claim && isFutureDateTimestampMs(claim.expiresAt, { nowMs: now }));
}

function sortReadyCards(a: WorkboardCard, b: WorkboardCard): number {
  const priorityRank: Record<WorkboardCard["priority"], number> = {
    urgent: 0,
    high: 1,
    normal: 2,
    low: 3,
  };
  return (
    priorityRank[a.priority] - priorityRank[b.priority] ||
    a.position - b.position ||
    a.createdAt - b.createdAt
  );
}

function selectStartableCards(
  cards: WorkboardCard[],
  limit: number,
  candidates: WorkboardCard[],
  ownerOverride: string | undefined,
  now: number,
  mode: "scheduled" | "exact",
  nodeTicketSlots: ReadonlyMap<string, WorkboardNodeTicketSlot>,
  usageLimits: ReadonlyMap<string, number>,
  ownerSlots: {
    active: ReadonlyMap<string, number>;
    limit: (card: WorkboardCard) => number;
  },
): {
  cards: WorkboardCard[];
  rejection?: WorkboardStartFailure;
  wait?: NodeTicketStartWait;
} {
  if (limit <= 0) {
    return { cards: [] };
  }
  // Selected node tickets join the running ones, so one pass cannot overfill
  // the pool or a capped route.
  const nodeTicketOccupants = cards.filter((card) =>
    workboardCardConsumesNodeTicketSlot(card, now),
  );
  const selected: WorkboardCard[] = [];
  const fallback: WorkboardCard[] = [];
  const selectedOwners = new Set<string>();
  const ordered = mode === "scheduled" ? candidates.toSorted(sortReadyCards) : candidates;
  for (const card of ordered) {
    const owner = ownerOverride || workboardCardSlotOwner(card, now);
    const nodeTicketSlot = nodeTicketSlots.get(card.id);
    const placement =
      nodeTicketSlot && workboardSlotPlacement(nodeTicketOccupants, nodeTicketSlot, now);
    const nodeTicketFull = placement?.full;
    const nodeId = nodeTicketSlot && (placement?.target ?? nodeTicketTarget(card))?.nodeId;
    const resetsAt = nodeId ? usageLimits.get(nodeId) : undefined;
    const claimRefusal = mode === "exact" ? workboardClaimRefusal(card, false) : undefined;
    const parentsWait =
      nodeTicketSlot &&
      nodeTicketDependencyWait(card, cards, now, claimRefusal, nodeTicketOccupants);
    // A round the operator moved from review to rework publishes its draft PR
    // first; the handoff's reopen then starts it, so a start now would only block it.
    const awaitingPublish =
      (card.status === "todo" || card.status === "ready") &&
      nodeTicketTarget(card)?.worktree?.handoff?.phase === "imported";
    // A card the claim would refuse gets that reason on a full slot as on a
    // free one; only a refusal for its parents or the slot alone may queue it.
    const cardRefusal = card.metadata?.archivedAt
      ? "Card is archived; restore it before starting."
      : cardHasActiveClaim(card, now)
        ? `Card is already claimed by ${card.metadata?.claim?.ownerId ?? "another worker"}.`
        : awaitingPublish
          ? mode === "exact"
            ? "This round's draft PR is published first; the rework round starts by itself right after, so there is nothing to start now."
            : ""
          : mode === "scheduled" &&
              (card.status !== "ready" || nodeTicketReopen(card, now)?.reviewed === false)
            ? ""
            : mode === "exact" &&
                card.status !== "backlog" &&
                card.status !== "todo" &&
                card.status !== "ready"
              ? `Card cannot start from ${card.status}; move it to backlog, todo, or ready first.`
              : parentsWait
                ? undefined
                : claimRefusal;
    const wait: NodeTicketStartWait | undefined =
      cardRefusal !== undefined
        ? undefined
        : (parentsWait ??
          (nodeId && resetsAt !== undefined
            ? { kind: "usage_limit", nodeId, resetsAt }
            : nodeTicketSlot && nodeTicketFull
              ? { kind: "slot", slot: nodeTicketSlot, full: nodeTicketFull }
              : undefined));
    const rejection =
      cardRefusal ??
      (wait
        ? nodeTicketStartWaitRefusal(wait)
        : !nodeTicketSlot && (ownerSlots.active.get(owner) ?? 0) >= ownerSlots.limit(card)
          ? `Owner ${owner} already has ${ownerSlots.active.get(owner)} active Workboard card(s); this board allows ${ownerSlots.limit(card)}. Complete or stop one before starting another card.`
          : undefined);
    if (rejection !== undefined) {
      if (mode === "exact") {
        return {
          cards: [],
          rejection: { cardId: card.id, title: card.title, error: rejection },
          ...(wait ? { wait } : {}),
        };
      }
      continue;
    }
    if (nodeTicketSlot) {
      // Node tickets share the pool, not their owner's slot. Count the pick
      // as the running, freshly claimed ticket its start makes it, on the
      // route node its claim will take.
      const picked =
        placement?.target && placement.target.nodeId !== card.metadata?.automation?.target?.nodeId
          ? withWorkboardRouteTarget(card, placement.target)
          : card;
      nodeTicketOccupants.push({
        ...picked,
        status: "running",
        metadata: { ...picked.metadata, claim: undefined },
      });
      selected.push(card);
      continue;
    }
    if (selectedOwners.has(owner)) {
      fallback.push(card);
      continue;
    }
    selectedOwners.add(owner);
    selected.push(card);
  }
  // Try each owner before a failed owner's extra cards consume the outage budget.
  return { cards: [...selected, ...fallback] };
}

export async function dispatchAndStartWorkboardCards(
  params: WorkboardDispatchStartParams,
): Promise<WorkboardDispatchAndStartResult> {
  const previous = pendingWorkboardDispatches.get(params.store);
  // Board filters must share their store's owner-capacity snapshot; otherwise
  // simultaneous passes can claim different cards for the same active worker.
  const dispatch = previous
    ? previous.then(() => runWorkboardDispatch(params))
    : runWorkboardDispatch(params);
  const settled = dispatch.then(
    () => undefined,
    () => undefined,
  );
  pendingWorkboardDispatches.set(params.store, settled);
  try {
    return await dispatch;
  } finally {
    if (pendingWorkboardDispatches.get(params.store) === settled) {
      pendingWorkboardDispatches.delete(params.store);
    }
  }
}

async function runWorkboardDispatch(
  params: WorkboardDispatchStartParams,
): Promise<WorkboardDispatchAndStartResult> {
  const now = params.options?.now ?? Date.now();
  const boardId = params.options?.boardId;
  const directCardId = params.options?.cardId;
  const assertOwnerCurrent = params.options?.assertOwnerCurrent;
  const probe = directCardId !== undefined && params.options?.queue === "probe";
  const directCard = !directCardId
    ? undefined
    : probe
      ? await params.store.previewStart(directCardId, now)
      : await params.store.prepareStart(directCardId, now, assertOwnerCurrent);
  const queue = directCard ? params.options?.queue : undefined;
  if ((queue === "drain" || probe) && !directCard?.startRequest) {
    // The operator moved the card away, or another start took it, meanwhile.
    return {
      promoted: [],
      reclaimed: [],
      blocked: [],
      orchestrated: [],
      count: 0,
      started: [],
      startFailures: [],
    };
  }
  const dispatch = directCard
    ? { promoted: [], reclaimed: [], blocked: [], orchestrated: [], count: 0 }
    : await params.store.dispatch({ now, boardId, assertOwnerCurrent });
  const maxStarts = resolveNonNegativeIntegerOption(
    params.options?.maxStarts,
    DEFAULT_DISPATCH_MAX_STARTS,
  );
  const started: WorkboardStartedRun[] = [];
  const startFailures: WorkboardStartFailure[] = [];
  const cards = await params.store.list();
  // A retro never starts; leaving it out keeps it from holding a pool slot or a start request.
  const candidates = directCard
    ? [directCard]
    : (await params.store.list({ boardId })).filter((card) => card.kind !== "retro");
  const ownerOverride = params.options?.ownerId?.trim() || undefined;
  const { boards } = await params.store.listBoards();
  const boardsById = new Map(boards.map((board) => [board.id, board]));
  const ownerSlotLimit = (card: WorkboardCard) =>
    workboardBoardOwnerSlotLimit(boardsById.get(cardBoardId(card)));
  // Owner capacity is shared across boards; each card's board sets how much of it may be used.
  const activeByOwner = new Map<string, number>();
  for (const card of cards) {
    if (workboardCardConsumesOwnerSlot(card, now)) {
      const owner = workboardCardSlotOwner(card);
      activeByOwner.set(owner, (activeByOwner.get(owner) ?? 0) + 1);
    }
  }
  const ownerHasRoom = (owner: string, card: WorkboardCard) =>
    (activeByOwner.get(owner) ?? 0) < ownerSlotLimit(card);
  // Allow one fallback per worker slot without draining the queue during an outage.
  const maxAttempts = maxStarts * 2;
  let attemptedStarts = 0;

  const nodeTicketSlots = await params.store.nodeTicketSlots(
    candidates.filter(
      (card) => isWorkboardNodeTicket(card) && (directCard || card.status === "ready"),
    ),
  );
  const selection = selectStartableCards(
    cards,
    maxStarts,
    candidates,
    ownerOverride,
    now,
    directCardId ? "exact" : "scheduled",
    nodeTicketSlots,
    await nodeUsageLimitHolds(
      cards,
      now,
      params.modelAccounts ?? gatewayModelAccounts,
      assertOwnerCurrent,
    ),
    { active: activeByOwner, limit: ownerSlotLimit },
  );
  if (probe) {
    return {
      ...dispatch,
      started,
      startFailures,
      ...(selection.wait ? { wait: selection.wait } : {}),
    };
  }
  // An exact start queues only on request, below.
  await queueMergeWaits(params.store, directCard ? [] : candidates, cards, nodeTicketSlots, now);
  let wait = selection.wait;
  if (selection.rejection) {
    startFailures.push(selection.rejection);
  }
  for (const card of selection.cards) {
    const ownerId = ownerOverride || workboardCardSlotOwner(card, now);
    if (started.length >= maxStarts || attemptedStarts >= maxAttempts) {
      break;
    }
    const nodeTarget = nodeTicketTarget(card);
    if (!nodeTarget && !ownerHasRoom(ownerId, card)) {
      continue;
    }
    const sessionKey = workboardSessionKeyForCard(card);
    let claimValue = "";
    let implicitWorkspaceCwd: string | undefined;
    let runStarted = false;
    let workspaceMutation: { before: WorkboardCard; after: WorkboardCard } | undefined;
    let preparedLaunch: WorkboardPreparedLaunch | undefined;
    const requestedWorkspace = card.metadata?.automation?.workspace;
    let workspaceAccess: WorkboardWorkspaceAccess;
    let targetWorkspace: string | undefined;
    let persistWorkspaceAccess: boolean;
    const assertRestrictedTarget = (root: string) =>
      assertRestrictedWorkboardTarget({
        root,
        agentId: card.agentId,
        sessionKey,
        modelProvider: params.options?.provider,
        modelId: params.options?.model,
        resolveAgentWorkspaceRuntime: params.options?.resolveAgentWorkspaceRuntime,
        worktrees: params.worktrees,
      });
    // Preflight failures leave the card unclaimed; keep them outside the
    // claim and launch compensation boundary below.
    try {
      if (nodeTarget) {
        // A node ticket runs code on another machine; only unrestricted
        // dispatchers may start one, and its worktree lives on that node.
        // Only operators set targets and the run never touches a Gateway
        // workspace, so the access recorded for the card's creator (a
        // sandboxed agent on a project board) does not apply.
        workspaceAccess = params.options?.workspaceAccess ?? { unrestricted: true };
        persistWorkspaceAccess = false;
        if (!workspaceAccess.unrestricted) {
          throw new Error("node-claude targets require unrestricted Workboard dispatch");
        }
        if (requestedWorkspace && requestedWorkspace.kind !== "scratch") {
          throw new Error("node-claude targets use a node worktree; remove the card workspace");
        }
        if (!params.nodeTickets) {
          throw new Error("node ticket runtime is unavailable for this dispatch");
        }
      } else {
        ({ workspaceAccess, targetWorkspace, persistWorkspaceAccess } =
          await resolveDispatchWorkspaceAccess({
            card,
            currentAccess: params.options?.workspaceAccess,
            resolveAgentWorkspace: params.options?.resolveAgentWorkspace,
          }));
        if (!requestedWorkspace || requestedWorkspace.kind === "scratch") {
          if (!workspaceAccess.unrestricted) {
            if (!targetWorkspace) {
              startFailures.push({
                cardId: card.id,
                title: card.title,
                error: "target agent workspace is unavailable for restricted dispatch",
              });
              continue;
            }
            implicitWorkspaceCwd = targetWorkspace;
            await assertCanonicalWorkboardRootAccess(implicitWorkspaceCwd, workspaceAccess);
            await assertRestrictedTarget(implicitWorkspaceCwd);
          }
        } else {
          const canonicalSourcePath = await assertWorkboardWorkspaceSourceAccess(
            requestedWorkspace,
            workspaceAccess,
          );
          if (
            canonicalSourcePath &&
            requestedWorkspace.kind === "dir" &&
            workspaceAccess.unrestricted
          ) {
            await assertCanonicalWorkboardRootAccess(canonicalSourcePath, workspaceAccess);
          }
          if (canonicalSourcePath && !workspaceAccess.unrestricted) {
            await assertCanonicalWorkboardRootAccess(canonicalSourcePath, workspaceAccess);
            await assertRestrictedTarget(canonicalSourcePath);
          }
        }
      }
      const { getSessionEntryAsync, resolveStorePath } =
        await import("openclaw/plugin-sdk/session-store-runtime");
      const config = await captureRuntimeConfigAsyncReader({ assertCurrent: assertOwnerCurrent })();
      const agentId = resolveSessionAgentId({ config, sessionKey });
      const worker = await getSessionEntryAsync({
        sessionKey,
        agentId,
        storePath: resolveStorePath(config.session?.store, { agentId }),
      });
      assertOwnerCurrent?.();
      if (worker?.archivedAt !== undefined) {
        const message = `The worker session for this card is archived. Restore it, or run openclaw sessions delete ${sessionKey} to start a fresh worker on the next dispatch.`;
        await params.store
          .addWorkerLog(card.id, { level: "warning", message, sessionKey })
          .catch(() => undefined);
        throw new Error(message);
      }
    } catch (error) {
      // A broader caller may retry a host-authorized card; it must never
      // override the card's own persisted workspace ceiling.
      const canRequestHostAccess =
        error instanceof WorkboardWorkspaceOutsideRootsError &&
        params.options?.workspaceAccess?.unrestricted === false &&
        card.metadata?.automation?.workspaceAccess?.unrestricted === true;
      const message = formatErrorMessage(error);
      startFailures.push({
        cardId: card.id,
        title: card.title,
        error: canRequestHostAccess
          ? `${message} Rerun with --admin to request operator.admin for full-host workspace access.`
          : message,
      });
      continue;
    }
    try {
      const claimed = await params.store.claim(
        card.id,
        {
          ownerId,
          ttlSeconds:
            card.metadata?.automation?.maxRuntimeSeconds ??
            (nodeTarget ? NODE_TICKET_DEFAULT_CLAIM_TTL_SECONDS : undefined),
        },
        {
          expectedAuthority: {
            boardId: cardBoardId(card),
            status: card.status,
            agentId: card.agentId,
            workspace: card.metadata?.automation?.workspace,
            workspaceAccess: card.metadata?.automation?.workspaceAccess,
            target: card.metadata?.automation?.target,
          },
          adoptWorkspaceAccess: persistWorkspaceAccess ? workspaceAccess : undefined,
          assertOwnerCurrent,
        },
      );
      claimValue = claimed.token;
      // Racing card changes never reached a worker and must not consume the
      // provider-outage budget or starve a later healthy candidate.
      attemptedStarts += 1;
      const context = await params.store.buildWorkerContext(card.id);
      assertOwnerCurrent?.();
      // The claim may have placed a pooled route's ticket on another node.
      const claimedTarget = nodeTarget && nodeTicketTarget(claimed.card);
      const nodeWorktree =
        claimedTarget && params.nodeTickets
          ? await createNodeTicketWorktree({
              runtime: params.nodeTickets,
              card: claimed.card,
              target: claimedTarget,
            })
          : undefined;
      const materialized = await materializeWorkspace({
        card: claimed.card,
        worktrees: params.worktrees,
        materializeWorktree: params.options?.materializeWorktree === true,
        workspaceAccess,
        assertOwnerCurrent,
      });
      const runCwd = materialized.cwd ?? implicitWorkspaceCwd;
      if (runCwd && !workspaceAccess.unrestricted) {
        await assertRestrictedTarget(runCwd);
      }
      const materializedWorkspace = materialized.workspace;
      if (materializedWorkspace) {
        const workspaceBase = await params.store.get(card.id);
        if (!workspaceBase) {
          throw new Error(`card not found: ${card.id}`);
        }
        const materializedCard = await params.store.update(
          card.id,
          { workspace: materializedWorkspace, workspaceAccess },
          { expectedUpdatedAt: workspaceBase.updatedAt },
        );
        workspaceMutation = { before: workspaceBase, after: materializedCard };
      }
      const prepared = await params.store.prepareExecutionLaunch(card.id, {
        requestedSessionKey: sessionKey,
        now,
        scope: { ownerId, token: claimValue },
        assertOwnerCurrent,
        ...(nodeWorktree ? { nodeWorktree } : {}),
      });
      const launched = prepared.card;
      preparedLaunch = prepared.launch;
      const runId = prepared.launch.provisionalRunId;
      assertOwnerCurrent?.();
      // The launch recorded the round's rung on the worktree it persisted.
      const roundWorktree = nodeTicketTarget(launched)?.worktree ?? nodeWorktree;
      const projectEnv = claimedTarget
        ? (await params.store.boardOrchestration(cardBoardId(claimed.card)))?.env
        : undefined;
      if (claimedTarget && roundWorktree && params.nodeTickets) {
        await writeNodeProjectEnv(
          params.nodeTickets,
          claimedTarget.nodeId,
          roundWorktree.path,
          projectEnv,
        );
      }
      const run =
        claimedTarget && roundWorktree && params.nodeTickets
          ? await startNodeTicketSession({
              runtime: params.nodeTickets,
              card: claimed.card,
              target: claimedTarget,
              worktree: roundWorktree,
              sessionKey,
              message: buildNodeTicketMessage({
                card: claimed.card,
                worktree: roundWorktree,
                context,
                grillLog: roundWorktree.grill?.pending
                  ? await params.store.readNodeGrillLog(roundWorktree)
                  : undefined,
                projectEnv,
              }),
            })
          : await params.subagent.run({
              sessionKey,
              ...(assertOwnerCurrent ? { assertCurrent: assertOwnerCurrent } : {}),
              message: [
                `Work on this OpenClaw Workboard card: ${claimed.card.title}`,
                "",
                "## Worker protocol",
                `Card id: ${claimed.card.id}`,
                `Claim ownerId: ${ownerId}`,
                `Claim token: ${claimValue}`,
                "",
                "Heartbeat with workboard_heartbeat using the card id and token while working.",
                "When done, call workboard_complete with the card id, token, summary, and proof.",
                "If you recorded proof separately, pass its returned proofId to workboard_complete.",
                "If blocked, call workboard_block with the card id, token, and reason.",
                "",
                context,
              ].join("\n"),
              toolsAlsoAllow: [...WORKBOARD_REQUIRED_WORKER_TOOLS],
              ...(params.options?.provider ? { provider: params.options.provider } : {}),
              ...(params.options?.model ? { model: params.options.model } : {}),
              lane: `workboard:${cardBoardId(card)}:${card.id}`,
              idempotencyKey: runId,
              lightContext: true,
              deliver: false,
              ...(runCwd ? { cwd: runCwd } : {}),
            });
      runStarted = true;
      const acceptedSessionKey = run.sessionKey?.trim() || sessionKey;
      const acceptedExecution: WorkboardExecution = {
        id: launched.execution?.id ?? `${launched.id}:agent-session`,
        kind: "agent-session",
        mode: "autonomous",
        status: "running",
        ...(run.runtime
          ? {
              engine: run.runtime.harness,
              model: `${run.runtime.provider}/${run.runtime.model}`,
            }
          : {}),
        sessionKey: acceptedSessionKey,
        runId: run.runId,
        startedAt: now,
        updatedAt: now,
      };
      const acceptedCard = {
        ...launched,
        sessionKey: acceptedSessionKey,
        runId: run.runId,
        execution: acceptedExecution,
      };
      const updated =
        (await params.store
          .acceptExecutionLaunch(card.id, {
            expectedLaunch: prepared.launch,
            acceptedAt: Math.max(Date.now(), prepared.launch.preparedAt),
            expectedSessionKey: sessionKey,
            expectedRunId: runId,
            sessionKey: acceptedSessionKey,
            runId: run.runId,
            execution: acceptedExecution,
          })
          .catch(() => undefined)) ?? acceptedCard;
      if (!nodeTarget) {
        activeByOwner.set(ownerId, (activeByOwner.get(ownerId) ?? 0) + 1);
      }
      started.push({
        cardId: updated.id,
        title: updated.title,
        sessionKey: acceptedSessionKey,
        runId: run.runId,
        ...(directCardId ? { card: updated } : {}),
      });
      // A worker already accepted this run. Logging must never revoke its
      // claim, block live execution, or reopen the owner's capacity slot.
      await params.store
        .addWorkerLog(
          updated.id,
          {
            level: "info",
            message: `Dispatcher started subagent run ${run.runId}.`,
            sessionKey: acceptedSessionKey,
            runId: run.runId,
          },
          { ownerId, token: claimValue },
        )
        .catch(() => undefined);
    } catch (error) {
      const message = formatErrorMessage(error);
      startFailures.push({
        cardId: card.id,
        title: card.title,
        error: message,
        ...(error instanceof WorkboardCardConflictError ||
        error instanceof WorkboardClaimAuthorityChangedError
          ? { changed: true }
          : {}),
      });
      if (error instanceof WorkboardSlotFullError && error.slot.kind === "node-tickets") {
        wait = { kind: "slot", slot: error.slot, full: error.full };
      }
      if (!claimValue || runStarted) {
        continue;
      }
      try {
        const reason = `Dispatcher could not start worker: ${message}`;
        if (preparedLaunch) {
          await params.store.failPreparedLaunch(card.id, {
            expectedLaunch: preparedLaunch,
            reason,
            failedAt: Date.now(),
          });
        } else {
          await params.store.block(
            card.id,
            { ownerId, token: claimValue, reason },
            { ownerId, token: claimValue },
          );
        }
      } catch {
        // Leave the original start failure visible; dispatch will diagnose stale claims later.
      }
      if (params.worktrees) {
        const failedCard = await params.store.get(card.id).catch(() => undefined);
        if (failedCard) {
          await cleanupWorkboardCardWorktree({
            store: params.store,
            worktrees: params.worktrees,
            card: failedCard,
            ...(workspaceMutation ? { workspaceMutation } : {}),
          }).catch(() => undefined);
        }
      }
    }
  }

  const queued =
    directCard && queue && wait && started.length === 0
      ? await queueNodeTicketStart(params.store, directCard.id, wait, now, "operator")
      : undefined;
  return {
    ...dispatch,
    started,
    startFailures,
    ...(queued ? { queued } : {}),
    ...(queued && wait?.kind === "slot" ? { queuedForSlot: wait.full } : {}),
    count: dispatch.count + started.length + startFailures.length,
  };
}

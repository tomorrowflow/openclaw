import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  WorkboardArtifact,
  WorkboardCard,
  WorkboardClaim,
  WorkboardCommentSource,
  WorkboardMetadata,
  WorkboardOrchestrationSettings,
  WorkboardRunAttempt,
} from "@openclaw/workboard-contract";
import {
  isFutureDateTimestampMs,
  resolveOptionalIntegerOption,
} from "openclaw/plugin-sdk/number-runtime";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { nodeGoneRetryPatch, runFailurePatch } from "./run-failure.js";
import { deriveChildIdempotencyKey } from "./store-automation.js";
import {
  appendComment,
  assertCanMutateClaimedCard,
  cardBoardId,
  cardChildIds,
  cardParentIds,
  cardRunId,
  cardSessionKey,
  closeRunningAttempts,
  workboardClaimRefusal,
} from "./store-card-helpers.js";
import {
  addWorkboardDurationMs,
  DEFAULT_CLAIM_TTL_MS,
  DEFAULT_NODE_TICKET_CONCURRENCY,
  isWorkboardClaimReclaimable,
  isWorkboardNodeTicket,
  type WorkboardClaimSlot,
  type WorkboardNodeTicketSlot,
  WorkboardClaimAuthorityChangedError,
  workboardNodeTicketRoute,
  MAX_CARD_ARTIFACTS,
  MAX_CARD_COMMENTS,
  MAX_BLOCK_REASON_CHARS,
  MAX_ATTEMPT_ERROR_CHARS,
  secondsToDurationMs,
  workboardBoardOwnerSlotLimit,
} from "./store-constants.js";
import type {
  WorkboardAgentActor,
  WorkboardBlockInput,
  WorkboardCardPatch,
  WorkboardClaimInput,
  WorkboardClaimOptions,
  WorkboardCompleteInput,
  WorkboardDecomposeInput,
  WorkboardHeartbeatInput,
  WorkboardMutationScope,
  WorkboardReassignInput,
  WorkboardReclaimInput,
  WorkboardSpecifyInput,
  WorkboardVerifyInput,
} from "./store-inputs.js";
import {
  appendCompletionProof,
  capText,
  clearDiagnostics,
  normalizeArtifact,
  normalizeProofInput,
  normalizeStatus,
  normalizeStringList,
} from "./store-normalizers.js";
import { WorkboardPromoteStore } from "./store-promote.js";
import { finishRun } from "./store-status-write.js";
import { normalizeBoundedString } from "./store-value-normalizers.js";
import { appendVerification, buildVerification, verificationFits } from "./store-verification.js";

class WorkboardClaimRefusedError extends Error {
  constructor(message: string) {
    super(message);
    // The name lets Gateway tool invocation return the actionable message.
    this.name = "ToolInputError";
  }
}

function assertClaimIdentity(claim: WorkboardClaim, input: WorkboardHeartbeatInput): void {
  const token = normalizeOptionalString(input.token);
  const ownerId = normalizeOptionalString(input.ownerId);
  if (token && !safeEqualSecret(token, claim.token)) {
    throw new Error("claim token does not match.");
  }
  if (!token && ownerId && ownerId !== claim.ownerId) {
    throw new Error("claim owner does not match.");
  }
}

export class WorkboardWorkflowStore extends WorkboardPromoteStore {
  /** D41 pool size for node tickets with a running turn; set once from plugin config. */
  nodeTicketConcurrency = DEFAULT_NODE_TICKET_CONCURRENCY;

  /** The pool slot a node ticket claims, with its board route's cap when set. */
  async nodeTicketSlot(card: WorkboardCard): Promise<WorkboardNodeTicketSlot> {
    return (await this.nodeTicketSlots([card])).get(card.id) ?? this.nodeTicketPoolSlot();
  }

  /** Slots for several node tickets, reading each board once. */
  async nodeTicketSlots(
    cards: readonly WorkboardCard[],
  ): Promise<Map<string, WorkboardNodeTicketSlot>> {
    const boards = new Map<string, Promise<WorkboardOrchestrationSettings | undefined>>();
    const slots = new Map<string, WorkboardNodeTicketSlot>();
    for (const card of cards) {
      const boardId = cardBoardId(card);
      const orchestration =
        boards.get(boardId) ??
        this.boardStore.lookup(boardId).then((entry) => entry?.board.orchestration);
      boards.set(boardId, orchestration);
      const route = workboardNodeTicketRoute(card, await orchestration);
      slots.set(card.id, { ...this.nodeTicketPoolSlot(), ...(route ? { route } : {}) });
    }
    return slots;
  }

  private nodeTicketPoolSlot(): WorkboardNodeTicketSlot {
    return { kind: "node-tickets", limit: this.nodeTicketConcurrency };
  }

  async claim(
    id: string,
    input: WorkboardClaimInput,
    options: WorkboardClaimOptions = {},
  ): Promise<{ card: WorkboardCard; token: string }> {
    const ownerId = normalizeBoundedString(input.ownerId, undefined, 120, "claim owner");
    if (!ownerId) {
      throw new Error("claim ownerId is required.");
    }
    const ttlSeconds = resolveOptionalIntegerOption(input.ttlSeconds, { min: 1 });
    const token =
      normalizeBoundedString(input.token, undefined, 160, "claim token") ?? randomUUID();
    return await this.enqueueMutation(async () => {
      const now = Date.now();
      const expiresAt = addWorkboardDurationMs(
        now,
        ttlSeconds ? secondsToDurationMs(ttlSeconds) : DEFAULT_CLAIM_TTL_MS,
      );
      const guarded = await this.promoteDependencyReady(await this.requireCard(id), now);
      if (guarded.metadata?.archivedAt) {
        throw new Error("card is archived.");
      }
      const expectedAuthority = options.expectedAuthority;
      if (
        expectedAuthority &&
        (guarded.status !== expectedAuthority.status ||
          cardBoardId(guarded) !== expectedAuthority.boardId ||
          guarded.agentId !== expectedAuthority.agentId ||
          !isDeepStrictEqual(
            guarded.metadata?.automation?.workspace,
            expectedAuthority.workspace,
          ) ||
          !isDeepStrictEqual(
            guarded.metadata?.automation?.workspaceAccess,
            expectedAuthority.workspaceAccess,
          ) ||
          !isDeepStrictEqual(guarded.metadata?.automation?.target, expectedAuthority.target))
      ) {
        throw new WorkboardClaimAuthorityChangedError();
      }
      const existingClaim = guarded.metadata?.claim;
      const activeClaim =
        existingClaim &&
        (isFutureDateTimestampMs(existingClaim.expiresAt, { nowMs: now }) ||
          // Direct claims must honor the same running-worker heartbeat grace
          // as dispatcher recovery; otherwise they silently steal live tokens.
          (guarded.status === "running" && !isWorkboardClaimReclaimable(existingClaim, now)))
          ? existingClaim
          : undefined;
      const parentIds = cardParentIds(guarded);
      const refusal = workboardClaimRefusal(
        guarded,
        Boolean(activeClaim),
        parentIds.length > 0 &&
          guarded.status !== "ready" &&
          guarded.status !== "blocked" &&
          !activeClaim &&
          (await this.parentsDone(parentIds)),
      );
      if (refusal) {
        throw new WorkboardClaimRefusedError(refusal);
      }
      if (activeClaim) {
        throw new WorkboardClaimRefusedError(`card already claimed by ${activeClaim.ownerId}.`);
      }
      const metadata = clearDiagnostics(guarded.metadata, ["stranded_ready"]);
      const slot: WorkboardClaimSlot = isWorkboardNodeTicket(guarded)
        ? await this.nodeTicketSlot(guarded)
        : {
            kind: "owner",
            ownerId,
            limit: workboardBoardOwnerSlotLimit(
              (await this.boardStore.lookup(cardBoardId(guarded)))?.board,
            ),
          };
      const card = await this.updateCard(
        guarded,
        {
          status:
            guarded.status === "backlog" || guarded.status === "todo" || guarded.status === "ready"
              ? "running"
              : guarded.status,
          ...(options.adoptWorkspaceAccess && !guarded.metadata?.automation?.workspaceAccess
            ? { workspaceAccess: options.adoptWorkspaceAccess }
            : {}),
          metadata: {
            ...metadata,
            claim: { ownerId, token, claimedAt: now, lastHeartbeatAt: now, expiresAt },
          },
        },
        {
          expectedUpdatedAt: guarded.updatedAt,
          claimSlot: { slot, now },
        },
      );
      return { card, token };
    }, options.assertOwnerCurrent);
  }

  async heartbeat(id: string, input: WorkboardHeartbeatInput): Promise<WorkboardCard> {
    const note = normalizeBoundedString(input.note, undefined, 400, "heartbeat note");
    return await this.updateMetadata(id, (existing) => {
      const claim = existing.metadata?.claim;
      if (!claim) {
        throw new Error("card is not claimed.");
      }
      const now = Math.max(Date.now(), claim.lastHeartbeatAt + 1);
      assertClaimIdentity(claim, input);
      const nextClaim = {
        ...claim,
        lastHeartbeatAt: now,
        expiresAt: claim.expiresAt
          ? addWorkboardDurationMs(
              now,
              Math.max(
                1,
                claim.expiresAt > claim.claimedAt
                  ? claim.expiresAt - claim.lastHeartbeatAt
                  : DEFAULT_CLAIM_TTL_MS,
              ),
            )
          : undefined,
      };
      const metadata = clearDiagnostics(existing.metadata, ["running_without_heartbeat"]);
      return {
        ...metadata,
        claim: nextClaim,
        comments: appendComment(metadata.comments, note, now),
      };
    });
  }

  async releaseClaim(
    id: string,
    input: WorkboardHeartbeatInput & { status?: unknown } = {},
    actor?: WorkboardAgentActor,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      const status = normalizeStatus(input.status, existing.status);
      const claim = existing.metadata?.claim;
      if (claim) {
        assertClaimIdentity(claim, input);
      }
      return await this.updateCard(
        existing,
        {
          status,
          metadata: { ...existing.metadata, claim: undefined },
        },
        { enforceStatusHolds: input.status !== undefined, actor },
      );
    });
  }

  async complete(
    id: string,
    input: WorkboardCompleteInput = {},
    scope: WorkboardMutationScope | null | undefined = input,
    actor?: WorkboardAgentActor,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(() => this.completeDirect(id, input, scope, actor));
  }

  private async completeDirect(
    id: string,
    input: WorkboardCompleteInput = {},
    scope: WorkboardMutationScope | null | undefined = input,
    actor?: WorkboardAgentActor,
  ): Promise<WorkboardCard> {
    const existing = await this.requireCard(id);
    assertCanMutateClaimedCard(existing, scope === null ? undefined : scope);
    const now = Date.now();
    const createdCardIds = normalizeStringList(input.createdCardIds, "created card ids", 120);
    const childIds = cardChildIds(existing);
    for (const createdCardId of createdCardIds) {
      const createdCard = await this.get(createdCardId);
      if (!createdCard) {
        throw new Error(`created card not found: ${createdCardId}`);
      }
      const linkedFromParent =
        childIds.includes(createdCardId) && cardParentIds(createdCard).includes(existing.id);
      if (!linkedFromParent) {
        throw new Error(`created card is not linked to this card: ${createdCardId}`);
      }
    }
    const summary = normalizeBoundedString(input.summary, undefined, 2000, "summary");
    const proofInput = isRecord(input.proof) ? input.proof : undefined;
    const proofId = normalizeBoundedString(input.proofId, undefined, 120, "proof id");
    if (input.proofId !== undefined && !proofId) {
      throw new Error("proofId must be a non-empty string.");
    }
    const proof = proofInput ? normalizeProofInput(proofInput, now) : undefined;
    const artifacts = Array.isArray(input.artifacts)
      ? input.artifacts
          .map((artifact) => normalizeArtifact({ ...artifact, createdAt: now }))
          .filter((artifact): artifact is WorkboardArtifact => artifact !== null)
          .slice(-MAX_CARD_ARTIFACTS)
      : [];
    const finished = finishRun(existing, "done", now);
    const metadata = clearDiagnostics(finished.metadata, ["missing_proof"]);
    const notifications = this.appendNotification(metadata, now, {
      kind: "completed",
      message: capText(summary, 240) ?? "Workboard card completed.",
      ...(cardSessionKey(existing) ? { sessionKey: cardSessionKey(existing) } : {}),
      ...(cardRunId(existing) ? { runId: cardRunId(existing) } : {}),
    });
    return await this.updateCard(
      existing,
      {
        ...finished,
        metadata: {
          ...metadata,
          automation: { ...metadata.automation, summary, createdCardIds },
          comments: appendComment(metadata.comments, summary, now),
          proof: appendCompletionProof(metadata.proof, proof, proofId),
          artifacts: artifacts.length
            ? [...(metadata.artifacts ?? []), ...artifacts].slice(-MAX_CARD_ARTIFACTS)
            : metadata.artifacts,
          notifications,
        },
      },
      {
        enforceStatusHolds: true,
        preserveProofId: proofId ?? proof?.id,
        actor,
        preserveNotificationId: notifications.at(-1)?.id,
      },
    );
  }

  /**
   * Records a checker's verdict. Evidence only: status, claim, proof, and dependency
   * scheduling are untouched, so it works the same before or after completion.
   */
  async verify(
    id: string,
    input: WorkboardVerifyInput,
    scope: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    const checkerId = normalizeOptionalString(scope.ownerId);
    if (!checkerId) {
      throw new Error("verification needs a caller identity.");
    }
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope);
      const verification = buildVerification(existing, input, checkerId, Date.now());
      if (!verificationFits(existing, verification)) {
        // A checker gets a visible refusal, as a tool input error, rather than a silent drop.
        throw new WorkboardClaimRefusedError(
          "card metadata has no room for this verification; shorten scope, note, or url.",
        );
      }
      return await this.updateCard(
        existing,
        {},
        { automationVerifications: appendVerification(existing, verification) },
      );
    });
  }

  protected buildBlockedCardPatch(
    existing: WorkboardCard,
    reason: string,
    now: number,
    options: { clearExecutionAssociation?: boolean } = {},
  ): WorkboardCardPatch & { metadata: WorkboardMetadata } {
    const finished = finishRun(existing, "blocked", now, reason);
    const metadata = finished.metadata;
    const notifications = this.appendNotification(metadata, now, {
      kind: "failed",
      message: capText(reason, 240) ?? "Workboard card blocked.",
      ...(cardSessionKey(existing) ? { sessionKey: cardSessionKey(existing) } : {}),
      ...(cardRunId(existing) ? { runId: cardRunId(existing) } : {}),
    });
    return {
      ...finished,
      ...(options.clearExecutionAssociation
        ? { sessionKey: null, runId: null, execution: null }
        : {}),
      metadata: {
        ...metadata,
        comments: appendComment(metadata.comments, reason, now),
        notifications,
      },
    };
  }

  async block(
    id: string,
    input: WorkboardBlockInput = {},
    scope: WorkboardMutationScope | null | undefined = input,
    options: { clearExecutionAssociation?: boolean } = {},
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope === null ? undefined : scope);
      const now = Date.now();
      const reason =
        normalizeBoundedString(input.reason, undefined, MAX_BLOCK_REASON_CHARS, "block reason") ??
        "Workboard card blocked.";
      return await this.updateCard(
        existing,
        this.buildBlockedCardPatch(existing, reason, now, options),
      );
    });
  }

  /**
   * Adds a Workboard notice to a published node ticket (D56), or one waiting
   * with questions, in the same write that moves the handoff's review cutoff
   * past it, so the notice is never mistaken for the review comment or answer
   * that starts the next round. A notice already posted this round only
   * applies its status again, so repeated moves do not stack copies.
   */
  async addNodeTicketNotice(
    id: string,
    input: {
      worktreePath: string;
      body: string;
      applies: (card: WorkboardCard) => boolean;
      status?: "backlog" | "review" | "done";
      /** The notice ends a conflict round before it ran, so the next conflict reopens the publish. */
      endsConflictRound?: true;
    },
    scope?: WorkboardMutationScope,
  ): Promise<void> {
    await this.enqueueMutation(async () => {
      await this.updateLatestCard(
        id,
        (card) => {
          assertCanMutateClaimedCard(card, scope);
          const target = card.metadata?.automation?.target;
          const handoff = target?.worktree?.handoff;
          if (
            !target?.worktree ||
            target.worktree.path !== input.worktreePath ||
            (handoff?.phase !== "published" &&
              handoff?.phase !== "questions" &&
              handoff?.phase !== "grilling") ||
            !input.applies(card)
          ) {
            return undefined;
          }
          const roundStart = handoff.phase === "published" ? handoff.publishedAt : handoff.askedAt;
          // Ending a conflict round must move reviewFrom past its conflict
          // comment, even when an earlier round posted the same notice.
          const posted =
            !input.endsConflictRound &&
            card.metadata?.comments?.some(
              (comment) => comment.createdAt > roundStart && comment.body === input.body,
            );
          if (posted) {
            return input.status && card.status !== input.status
              ? { status: input.status }
              : undefined;
          }
          const now = Date.now();
          let kept = handoff;
          if (handoff.phase === "published" && input.endsConflictRound) {
            const { conflictReworkAt: _at, conflictReworkFromDone: _fromDone, ...rest } = handoff;
            kept = rest;
          }
          return {
            ...(input.status ? { status: input.status } : {}),
            metadata: {
              ...card.metadata,
              comments: [
                ...(card.metadata?.comments ?? []),
                { id: randomUUID(), body: input.body, createdAt: now },
              ].slice(-MAX_CARD_COMMENTS),
              automation: {
                ...card.metadata?.automation,
                target: {
                  ...target,
                  worktree: {
                    ...target.worktree,
                    // Comments never answer a grilling question, so it keeps no cutoff.
                    handoff: handoff.phase === "grilling" ? handoff : { ...kept, reviewFrom: now },
                  },
                },
              },
            },
          };
        },
        { allowAutomationLaunch: true },
      );
    });
  }

  async unblock(id: string, scope?: WorkboardMutationScope): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope);
      const metadata = clearDiagnostics(existing.metadata, ["blocked_too_long"]);
      return await this.updateCard(existing, {
        status: "todo",
        metadata: { ...metadata, stale: null },
      });
    });
  }

  /** `source` authors the reason's comment: the operator, or the agent whose tool call it is. */
  async reassign(
    id: string,
    input: WorkboardReassignInput,
    scope: WorkboardMutationScope | null | undefined,
    source: WorkboardCommentSource,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope === null ? undefined : scope);
      const agentId =
        input.agentId === undefined ? existing.agentId : normalizeOptionalString(input.agentId);
      const status = normalizeStatus(input.status, existing.status);
      const reason = normalizeBoundedString(input.reason, undefined, 1000, "reassign reason");
      const shouldResetFailures = input.resetFailures !== false;
      const baseMetadata = shouldResetFailures
        ? clearDiagnostics(existing.metadata, ["blocked_too_long", "repeated_failures"])
        : existing.metadata;
      const metadata = {
        ...baseMetadata,
        ...(shouldResetFailures ? { failureCount: 0 } : {}),
        comments: appendComment(baseMetadata?.comments, reason, undefined, source),
      };
      return await this.updateCard(
        existing,
        { agentId, status, metadata },
        { enforceStatusHolds: true, actor: source === "operator" ? undefined : source },
      );
    });
  }

  /** `source` authors the reason's comment, as for {@link reassign}. */
  async reclaim(
    id: string,
    input: WorkboardReclaimInput,
    scope: WorkboardMutationScope | null | undefined,
    source: WorkboardCommentSource,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope === null ? undefined : scope);
      const now = Date.now();
      const reason =
        normalizeBoundedString(input.reason, undefined, 1000, "reclaim reason") ??
        "Workboard claim reclaimed.";
      const targetStatus =
        input.status === undefined
          ? existing.status === "running"
            ? "ready"
            : existing.status
          : normalizeStatus(input.status, existing.status);
      const reclaimed = await this.updateCard(
        existing,
        {
          status: targetStatus,
          execution: existing.execution?.status === "running" ? null : existing.execution,
          metadata: {
            ...existing.metadata,
            claim: undefined,
            attempts: closeRunningAttempts(existing.metadata?.attempts, now, "stopped", reason),
            comments: appendComment(existing.metadata?.comments, reason, now, source),
            stale: null,
          },
        },
        { enforceStatusHolds: true, actor: source === "operator" ? undefined : source },
      );
      return await this.promoteDependencyReady(reclaimed, now);
    });
  }

  /**
   * Records a run's turn-end facts on the attempt with its run id; other attempts and cards are left alone.
   * The error stays on the attempt through the lifecycle write that later closes it;
   * on a card that write already blocked, it settles the failure ({@link runFailurePatch}).
   */
  async recordAttemptEnd(
    id: string,
    runId: string,
    end: { contextTokens?: number; error?: string },
  ): Promise<WorkboardCard | undefined> {
    const error = capText(end.error, MAX_ATTEMPT_ERROR_CHARS);
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const attempts = [...(card.metadata?.attempts ?? [])];
          const index = attempts.findIndex((attempt) => attempt.runId === runId);
          const attempt = attempts[index];
          if (!attempt) {
            return undefined;
          }
          const next = {
            ...attempt,
            ...(end.contextTokens === undefined ? {} : { contextTokens: end.contextTokens }),
            ...(error ? { error } : {}),
          };
          if (isDeepStrictEqual(next, attempt)) {
            return undefined;
          }
          attempts[index] = next;
          const recorded = { ...card, metadata: { ...card.metadata, attempts } };
          return runFailurePatch(recorded, Date.now()) ?? { metadata: recorded.metadata };
        },
        { allowAutomationLaunch: true },
      );
      return result.updated ? result.card : undefined;
    });
  }

  /**
   * Settles a launch the dispatcher blocked before its run started: a node
   * that was not connected queues the ticket once more, as a run's node drop
   * does ({@link nodeGoneRetryPatch}).
   */
  async settleLaunchFailure(id: string, error: string): Promise<void> {
    await this.enqueueMutation(async () => {
      await this.updateLatestCard(id, (card) => nodeGoneRetryPatch(card, error, Date.now()), {
        allowAutomationLaunch: true,
      });
    });
  }

  async runs(id: string): Promise<{ card: WorkboardCard; attempts: WorkboardRunAttempt[] }> {
    const card = await this.requireCard(id);
    return { card, attempts: card.metadata?.attempts ?? [] };
  }

  async specify(
    id: string,
    input: WorkboardSpecifyInput = {},
    scope?: WorkboardMutationScope | null,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const existing = await this.requireCard(id);
      assertCanMutateClaimedCard(existing, scope === null ? undefined : scope);
      if (
        existing.status !== "triage" &&
        existing.status !== "backlog" &&
        existing.status !== "todo"
      ) {
        throw new Error("only triage, backlog, or todo cards can be specified.");
      }
      const requestedStatus = normalizeStatus(input.status, "todo");
      if (requestedStatus !== "todo") {
        throw new Error("specified cards must move to todo.");
      }
      const now = Date.now();
      const summary = normalizeBoundedString(input.summary, undefined, 2000, "spec summary");
      const metadata = {
        ...existing.metadata,
        comments: appendComment(existing.metadata?.comments, summary, now),
        automation: {
          ...existing.metadata?.automation,
          summary: summary ?? existing.metadata?.automation?.summary,
        },
      };
      const { summary: _summary, status: _status, ...cardPatch } = input;
      return await this.updateCard(
        existing,
        {
          ...cardPatch,
          status: "todo",
          metadata,
        },
        { enforceStatusHolds: true, event: { kind: "specified" }, eventAt: now },
      );
    });
  }

  async decompose(
    id: string,
    input: WorkboardDecomposeInput = {},
    scope?: WorkboardMutationScope | null,
    actor?: WorkboardAgentActor,
  ): Promise<{ parent: WorkboardCard; children: WorkboardCard[] }> {
    return await this.enqueueMutation(async () => {
      const parent = await this.requireCard(id);
      assertCanMutateClaimedCard(parent, scope === null ? undefined : scope);
      const childrenInput = Array.isArray(input.children) ? input.children : [];
      if (childrenInput.length === 0) {
        throw new Error("children are required.");
      }
      if (childrenInput.length > 20) {
        throw new Error("at most 20 children can be created at once.");
      }
      const parentAutomation = parent.metadata?.automation;
      const children: WorkboardCard[] = [];
      for (const child of childrenInput) {
        if (!isRecord(child)) {
          throw new Error("children must be objects.");
        }
        const created = await this.createDirect(
          {
            ...child,
            parents: [parent.id],
            boardId: child.boardId ?? parentAutomation?.boardId,
            tenant: child.tenant ?? parentAutomation?.tenant,
            createdByCardId: parent.id,
            idempotencyKey:
              child.idempotencyKey ??
              deriveChildIdempotencyKey(parentAutomation?.idempotencyKey, children.length + 1),
          },
          scope === null ? undefined : scope,
        );
        children.push(
          cardParentIds(created).includes(parent.id)
            ? created
            : await this.linkCardsDirect(parent.id, created.id, Date.now(), {
                allowStatusOnlyActiveChild: true,
                scope: scope === null ? undefined : scope,
              }),
        );
      }
      const summary = normalizeBoundedString(input.summary, undefined, 2000, "decompose summary");
      const completeParent = input.completeParent !== false;
      const updatedParent = completeParent
        ? await this.completeDirect(
            parent.id,
            { summary, createdCardIds: children.map((child) => child.id) },
            scope,
            actor,
          )
        : await (async () => {
            const latestParent = await this.requireCard(parent.id);
            return await this.updateCard(
              latestParent,
              {
                status:
                  latestParent.status === "triage" || latestParent.status === "backlog"
                    ? "todo"
                    : latestParent.status,
                metadata: {
                  ...latestParent.metadata,
                  automation: {
                    ...latestParent.metadata?.automation,
                    summary,
                    createdCardIds: children.map((child) => child.id),
                  },
                },
              },
              { enforceStatusHolds: true },
            );
          })();
      const decomposedParent = await this.updateCard(
        updatedParent,
        {},
        {
          event: { kind: "decomposed" },
          expectedUpdatedAt: updatedParent.updatedAt,
        },
      );
      return { parent: decomposedParent, children };
    });
  }
}

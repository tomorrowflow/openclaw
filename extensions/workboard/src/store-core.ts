import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  WorkboardCard,
  WorkboardCommentSource,
  WorkboardDeleteResult,
  WorkboardLink,
  WorkboardMetadata,
  WorkboardProbe,
  WorkboardStatus,
} from "@openclaw/workboard-contract";
import { resolveNonNegativeIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { definedFields } from "../record-fields.js";
import { withImportedNodeTicketMove } from "./node-ticket-acceptance.js";
import { assertAgentMayMoveCard } from "./node-ticket-probe.js";
import type { PersistedWorkboardCard } from "./persistence-types.js";
import { verdictCommentPatch } from "./review-decisions.js";
import { sessionCaptureCardId } from "./session-capture-id.js";
import { normalizeAutomationPatch, normalizeCardAutomation } from "./store-automation.js";
import {
  assertCanMutateClaimedCard,
  cardBoardId,
  cardParentIds,
  cardSessionKey,
  isActiveDependencyTarget,
  isDependencyPromotableStatus,
  syncExecutionAttemptMetadata,
  updateEvent,
  appendEvent,
} from "./store-card-helpers.js";
import { newCardIdentity, updatedCardIdentity } from "./store-card-number.js";
import { WorkboardBoardChangelogStore } from "./store-changelog.js";
import {
  MAX_CARD_COMMENTS,
  MAX_CARD_WORKER_LOGS,
  MAX_COMMENT_BODY_CHARS,
  MAX_NODE_SESSION_KEY_CHARS,
  assertWorkboardSlotClaimed,
  POSITION_STEP,
  withWorkboardRouteTarget,
  withStartRequest,
} from "./store-constants.js";
import {
  splitOwnedCardPatch,
  type WorkboardCardPatch,
  type WorkboardCommentInput,
  type WorkboardLinkInput,
  type WorkboardLinkedCreateInput,
  type WorkboardMutationScope,
  type WorkboardOwnedCardPatch,
  type WorkboardUpdateCardOptions,
} from "./store-inputs.js";
import { trimMetadataToBudget } from "./store-metadata-budget.js";
import {
  appendLinkPreservingDependencies,
  metadataIsEmpty,
  normalizeBoardId,
  normalizeExecution,
  normalizeLinkType,
  normalizeMetadata,
  normalizeNotes,
  normalizePriority,
  normalizeStatus,
  normalizeStringList,
  normalizeTemplateId,
  normalizeTimestamp,
  syncExecutionSessionKey,
} from "./store-normalizers.js";
import { readCards } from "./store-read.js";
import { resolveLifecycleStatusWrite, settleManualStatusTransition } from "./store-status-write.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import { normalizeBoundedString, normalizeRunId } from "./store-value-normalizers.js";
import { normalizeWithoutVerifications, withStoredVerifications } from "./store-verification.js";

export class WorkboardCoreStore extends WorkboardBoardChangelogStore {
  private lastNotificationSequence = 0;

  async compensateWorkspaceMutation(before: WorkboardCard, after: WorkboardCard): Promise<void> {
    await this.enqueueMutation(async () => {
      const current = await this.get(after.id);
      const currentAutomation = current?.metadata?.automation;
      const afterAutomation = after.metadata?.automation;
      if (
        !current ||
        !isDeepStrictEqual(currentAutomation?.workspace, afterAutomation?.workspace) ||
        !isDeepStrictEqual(currentAutomation?.workspaceAccess, afterAutomation?.workspaceAccess)
      ) {
        return;
      }
      const automation = { ...currentAutomation };
      const originalAutomation = before.metadata?.automation;
      for (const key of ["workspace", "workspaceAccess"] as const) {
        if (originalAutomation?.[key] === undefined) {
          delete automation[key];
        }
      }
      const metadata = {
        ...current.metadata,
        automation: {
          ...automation,
          ...(originalAutomation?.workspace ? { workspace: originalAutomation.workspace } : {}),
          ...(originalAutomation?.workspaceAccess
            ? { workspaceAccess: originalAutomation.workspaceAccess }
            : {}),
        },
      };
      const restored = {
        ...current,
        metadata,
        updatedAt: Math.max(Date.now(), current.updatedAt + 1),
      };
      await this.store.registerIfUpdatedAt(
        restored.id,
        { version: 1, card: restored },
        current.updatedAt,
      );
    });
  }

  protected async updateLatestCard(
    id: string,
    buildPatch: (current: WorkboardCard) => WorkboardOwnedCardPatch | undefined,
    options: WorkboardUpdateCardOptions = {},
  ): Promise<{ card: WorkboardCard; updated: boolean }> {
    const current = await this.requireCard(id);
    if (
      options.expectedUpdatedAt !== undefined &&
      current.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new WorkboardCardConflictError(current);
    }
    const ownedPatch = buildPatch(current);
    if (!ownedPatch) {
      return { card: current, updated: false };
    }
    const { patch, owned } = splitOwnedCardPatch(ownedPatch);
    const card = await this.updateCard(current, patch, {
      ...options,
      ...owned,
      expectedUpdatedAt: current.updatedAt,
    });
    return { card, updated: card.updatedAt !== current.updatedAt };
  }

  protected async updateMetadata(
    id: string,
    mutate: (existing: WorkboardCard) => WorkboardMetadata,
    options: { preserveProofId?: string; expectedUpdatedAt?: number } = {},
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (current) => ({ metadata: mutate(current) }),
        options,
      );
      return result.card;
    });
  }

  protected async deleteDetachedAttachments(
    existing: WorkboardCard,
    next: WorkboardCard,
  ): Promise<void> {
    const nextIds = new Set(next.metadata?.attachments?.map((attachment) => attachment.id) ?? []);
    for (const attachment of existing.metadata?.attachments ?? []) {
      if (!nextIds.has(attachment.id)) {
        await this.attachmentStore.delete(attachment.id);
      }
    }
  }

  protected nextNotificationSequence(now: number): number {
    const base = Math.max(0, Math.trunc(now)) * 1000;
    this.lastNotificationSequence = Math.max(this.lastNotificationSequence + 1, base);
    return this.lastNotificationSequence;
  }

  async get(id: string): Promise<WorkboardCard | undefined> {
    const entry = await this.store.lookup(id.trim());
    return entry?.card;
  }

  async requireCardByIdOrPrefix(id: string): Promise<WorkboardCard> {
    const exact = await this.get(id);
    if (exact) {
      return exact;
    }
    const prefix = id.trim();
    if (!prefix) {
      throw new Error(`card not found: ${id}`);
    }
    const [match, other] = await this.store.findCardIdsByPrefix(prefix);
    if (other !== undefined) {
      throw new Error(`Ambiguous card id prefix: ${prefix} (at least 2 matches)`);
    }
    const card = match === undefined ? undefined : (await this.store.lookup(match))?.card;
    if (!card) {
      throw new Error(`card not found: ${id}`);
    }
    return card;
  }

  protected async requireCard(id: string): Promise<WorkboardCard> {
    const card = await this.get(id);
    if (!card) {
      throw new Error(`card not found: ${id}`);
    }
    return card;
  }

  private async removeReferencesToCard(
    cardId: string,
  ): Promise<NonNullable<WorkboardDeleteResult["referenceUpdates"]>> {
    const referenceUpdates: NonNullable<WorkboardDeleteResult["referenceUpdates"]> = [];
    for (const card of await this.list()) {
      if (!card.metadata?.links?.some((link) => link.targetCardId === cardId)) {
        continue;
      }
      let previousUpdatedAt = card.updatedAt;
      const result = await this.updateLatestCard(card.id, (current) => {
        const links = current.metadata?.links;
        if (!links?.some((link) => link.targetCardId === cardId)) {
          return undefined;
        }
        previousUpdatedAt = current.updatedAt;
        return {
          metadata: {
            ...current.metadata,
            links: links.filter((link) => link.targetCardId !== cardId),
          },
        };
      });
      if (result.updated) {
        referenceUpdates.push({
          id: card.id,
          previousUpdatedAt,
          updatedAt: result.card.updatedAt,
        });
      }
    }
    return referenceUpdates;
  }

  async create(
    input: WorkboardLinkedCreateInput,
    scope?: WorkboardMutationScope,
    assertOwnerCurrent?: () => void,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(() => this.createDirect(input, scope), assertOwnerCurrent);
  }

  protected async createDirect(
    input: WorkboardLinkedCreateInput,
    scope?: WorkboardMutationScope,
    options: { cardId?: string; insertIfAbsent?: boolean; probe?: WorkboardProbe } = {},
  ): Promise<WorkboardCard> {
    const now = Date.now();
    const requestedStatus = normalizeStatus(input.status, "todo");
    const cards = await this.list();
    const parents = normalizeStringList(input.parents, "parents", 120);
    const cardAutomation = normalizeCardAutomation(input);
    // Host-issued like the launch state: raw metadata cannot declare a probe.
    const automation = options.probe ? { ...cardAutomation, probe: options.probe } : cardAutomation;
    const heldBySchedule =
      Boolean(automation?.scheduledAt && automation.scheduledAt > now) &&
      requestedStatus !== "blocked";
    let status: WorkboardStatus = heldBySchedule ? "scheduled" : requestedStatus;
    let heldByDependencies = false;
    if (parents.length > 0 && (status === "running" || status === "review")) {
      status = "todo";
      heldByDependencies = true;
    }
    if (automation?.idempotencyKey) {
      const existing = cards.find(
        (card) =>
          card.metadata?.automation?.idempotencyKey === automation.idempotencyKey &&
          card.metadata?.automation?.tenant === automation.tenant &&
          cardBoardId(card) === (automation.boardId ?? "default"),
      );
      if (existing) {
        return existing;
      }
    }
    const resolvedParentIds = new Set<string>();
    for (const parentId of parents) {
      const parent = await this.requireCardByIdOrPrefix(parentId);
      assertCanMutateClaimedCard(parent, scope);
      resolvedParentIds.add(parent.id);
    }
    const [onlyParentId] = resolvedParentIds;
    const childAutomation =
      resolvedParentIds.size === 1
        ? { ...automation, createdByCardId: automation?.createdByCardId ?? onlyParentId }
        : automation;
    const normalizedPosition = resolveNonNegativeIntegerOption(input.position, Number.NaN);
    const notes = normalizeNotes(input.notes);
    const sessionKey = normalizeOptionalString(input.sessionKey);
    const runId = normalizeRunId(input.runId);
    const sourceUrl = normalizeOptionalString(input.sourceUrl);
    const normalizedExecution = normalizeExecution(input.execution);
    const execution =
      normalizedExecution?.status === "running" && (heldBySchedule || heldByDependencies)
        ? undefined
        : normalizedExecution;
    const startedAt =
      input.startedAt === undefined
        ? status === "running"
          ? now
          : undefined
        : normalizeTimestamp(input.startedAt, 0) || undefined;
    const completedAt =
      input.completedAt === undefined
        ? status === "done"
          ? now
          : undefined
        : normalizeTimestamp(input.completedAt, 0) || undefined;
    const { metadata, agentId } = await this.withBoardDefaults(
      normalizeMetadata(
        input.metadata,
        {
          templateId: normalizeTemplateId(input.templateId),
          ...(childAutomation ? { automation: childAutomation } : {}),
        },
        { allowDependencyLinks: false, allowArchivedAt: false },
      ),
      input,
      sessionKey,
    );
    const syncedMetadata = trimMetadataToBudget(
      syncExecutionAttemptMetadata(metadata, execution, now),
    );
    const boardId = syncedMetadata.automation?.boardId ?? "default";
    const identity = await newCardIdentity(this, { cards, boardId, input, probe: options.probe });
    const position = Number.isFinite(normalizedPosition)
      ? normalizedPosition
      : Math.max(
          0,
          ...cards
            .filter((card) => card.status === status && cardBoardId(card) === boardId)
            .map((card) => card.position),
        ) + POSITION_STEP;
    let card: WorkboardCard = {
      id: options.cardId ?? randomUUID(),
      ...identity,
      status,
      priority: normalizePriority(input.priority, "normal"),
      labels: normalizeCappedStringList(input.labels, "labels"),
      position,
      createdAt: now,
      updatedAt: now,
      events: [
        {
          id: randomUUID(),
          kind: "created",
          at: now,
          toStatus: status,
          ...(sessionKey ? { sessionKey } : {}),
          ...(runId ? { runId } : {}),
        },
      ],
      ...(notes ? { notes } : {}),
      ...(agentId ? { agentId } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(runId ? { runId } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(execution ? { execution } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(!metadataIsEmpty(syncedMetadata) ? { metadata: syncedMetadata } : {}),
    };
    if (options.insertIfAbsent) {
      const inserted = await this.store.registerIfAbsent(card.id, { version: 1, card });
      if (!inserted) {
        const winner = await this.get(card.id);
        if (!winner) {
          throw new Error("captured session card disappeared during creation.");
        }
        return winner;
      }
    } else {
      await this.store.register(card.id, { version: 1, card });
    }
    for (const parentId of resolvedParentIds) {
      card = await this.linkCardsDirect(parentId, card.id, now, {
        allowStatusOnlyActiveChild: true,
        scope,
      });
    }
    return card;
  }

  async captureSession(input: WorkboardLinkedCreateInput): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const sessionKey = normalizeOptionalString(input.sessionKey);
      if (!sessionKey) {
        throw new Error("sessionKey is required.");
      }
      const boardId = normalizeBoardId(input.boardId) ?? "default";
      await this.assertCardsBoard(boardId);
      const matches = (await readCards(this.store, { kind: "session", sessionKey }))
        .filter((card) => cardSessionKey(card) === sessionKey)
        .toSorted((left, right) => right.updatedAt - left.updatedAt);
      const existing = matches.find((card) => !card.metadata?.archivedAt) ?? matches[0];
      if (existing) {
        if (!existing.metadata?.archivedAt) {
          return existing;
        }
        const restored = await this.updateLatestCard(existing.id, (current) => {
          if (cardSessionKey(current) !== sessionKey) {
            throw new Error("captured session identity collision.");
          }
          return current.metadata?.archivedAt
            ? { metadata: { ...current.metadata, archivedAt: 0 } }
            : undefined;
        });
        return restored.card;
      }
      const cardId = sessionCaptureCardId(sessionKey);
      const winner = await this.createDirect({ ...input, boardId, parents: undefined }, undefined, {
        cardId,
        insertIfAbsent: true,
      });
      if (cardSessionKey(winner) !== sessionKey) {
        throw new Error("captured session identity collision.");
      }
      return winner;
    });
  }

  async update(
    id: string,
    patch: WorkboardCardPatch,
    options: { expectedUpdatedAt?: number } = {},
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(
      async () =>
        await this.updateCard(await this.requireCard(id), patch, {
          allowMetadataDependencyLinks: false,
          enforceStatusHolds: true,
          expectedUpdatedAt: options.expectedUpdatedAt,
        }),
    );
  }

  protected async updateCard(
    existing: WorkboardCard,
    patch: WorkboardCardPatch,
    options: WorkboardUpdateCardOptions = {},
  ): Promise<WorkboardCard> {
    if (
      options.expectedUpdatedAt !== undefined &&
      existing.updatedAt !== options.expectedUpdatedAt
    ) {
      throw new WorkboardCardConflictError(existing);
    }
    const statusWrite = resolveLifecycleStatusWrite(existing, patch);
    if (!statusWrite) {
      return existing;
    }
    const { effectivePatch, hasFreshLifecycleStatusSource } = statusWrite;
    const status = normalizeStatus(effectivePatch.status, existing.status);
    const now = Math.max(Date.now(), existing.updatedAt + 1);
    const startedAt =
      effectivePatch.startedAt === undefined
        ? status === "running"
          ? (existing.startedAt ?? now)
          : existing.startedAt
        : normalizeTimestamp(effectivePatch.startedAt, 0) || undefined;
    const completedAt =
      effectivePatch.completedAt === undefined
        ? status === "done"
          ? (existing.completedAt ?? now)
          : undefined
        : normalizeTimestamp(effectivePatch.completedAt, 0) || undefined;
    const sessionKey =
      effectivePatch.sessionKey === undefined
        ? existing.sessionKey
        : normalizeOptionalString(effectivePatch.sessionKey);
    let execution =
      effectivePatch.execution === undefined
        ? effectivePatch.sessionKey === undefined
          ? existing.execution
          : syncExecutionSessionKey(existing.execution, sessionKey)
        : normalizeExecution(effectivePatch.execution);
    let metadata = normalizeWithoutVerifications(effectivePatch.metadata, existing, options);
    if (status !== existing.status && !hasFreshLifecycleStatusSource) {
      ({ execution, metadata } = settleManualStatusTransition({
        existing,
        status,
        execution,
        metadata,
        now,
        nextNotificationSequence: () => this.nextNotificationSequence(now),
        preserveProofId: options.preserveProofId,
      }));
    }
    const automationPatch = normalizeAutomationPatch(effectivePatch, metadata.automation);
    if (automationPatch) {
      metadata = trimMetadataToBudget({ ...metadata, ...automationPatch }, options);
    }
    const identity = await updatedCardIdentity(this, existing, effectivePatch);
    let next = definedFields<WorkboardCard>({
      ...existing,
      ...identity,
      notes:
        effectivePatch.notes === undefined ? existing.notes : normalizeNotes(effectivePatch.notes),
      status,
      priority: normalizePriority(effectivePatch.priority, existing.priority),
      labels:
        effectivePatch.labels === undefined
          ? existing.labels
          : normalizeCappedStringList(effectivePatch.labels, "labels"),
      agentId:
        effectivePatch.agentId === undefined
          ? existing.agentId
          : normalizeOptionalString(effectivePatch.agentId),
      sessionKey,
      runId:
        effectivePatch.runId === undefined ? existing.runId : normalizeRunId(effectivePatch.runId),
      sourceUrl:
        effectivePatch.sourceUrl === undefined
          ? existing.sourceUrl
          : normalizeOptionalString(effectivePatch.sourceUrl),
      execution,
      metadata:
        effectivePatch.templateId === undefined
          ? metadata
          : { ...metadata, templateId: normalizeTemplateId(effectivePatch.templateId) },
      position:
        effectivePatch.position === undefined
          ? existing.position
          : resolveNonNegativeIntegerOption(effectivePatch.position, existing.position),
      updatedAt: now,
      reviewDecisions: options.reviewDecisions ?? existing.reviewDecisions,
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
    });
    next.metadata = withStoredVerifications(
      syncExecutionAttemptMetadata(next.metadata ?? {}, execution, now),
      existing,
      options,
    );
    next = withStartRequest(next, options.startRequest, now);
    assertAgentMayMoveCard(existing, next, options.actor);
    const moved = next;
    next = await withImportedNodeTicketMove({
      existing,
      next: moved,
      actor: options.actor,
      baseCheck: options.baseCheck,
      now,
      startHeld: async () => await this.startHeld(now),
      board: async () => await this.boardOrchestration(cardBoardId(moved)),
    });
    next.events = appendEvent(
      next,
      options.event ?? updateEvent(existing, next),
      options.eventAt ?? now,
    );
    if (options.enforceStatusHolds && effectivePatch.status !== undefined) {
      await this.assertActiveStatusAllowed(existing, next, now);
    }
    if (status !== "done") {
      delete next.completedAt;
    }
    if (effectivePatch.startedAt !== undefined && !startedAt) {
      delete next.startedAt;
    }
    if (effectivePatch.completedAt !== undefined && !completedAt) {
      delete next.completedAt;
    }
    if (metadataIsEmpty(next.metadata)) {
      delete next.metadata;
    }
    const expectedUpdatedAt = options.expectedUpdatedAt ?? existing.updatedAt;
    const nextEntry: PersistedWorkboardCard = { version: 1, card: next };
    let updated: boolean;
    if (options.claimSlot) {
      const result = await this.store.claimIfSlotAvailable(
        next.id,
        nextEntry,
        expectedUpdatedAt,
        options.claimSlot.slot,
        options.claimSlot.now,
      );
      assertWorkboardSlotClaimed(options.claimSlot.slot, result);
      if (typeof result === "object") {
        next = withWorkboardRouteTarget(next, result.placed);
      }
      updated = result !== "conflict";
    } else {
      updated = await this.store.registerIfUpdatedAt(next.id, nextEntry, expectedUpdatedAt);
    }
    if (updated) {
      await this.deleteDetachedAttachments(existing, next);
      return next;
    }
    const current = await this.get(next.id);
    if (!current) {
      throw new Error(`card not found: ${existing.id}`);
    }
    throw new WorkboardCardConflictError(current);
  }

  private async assertActiveStatusAllowed(
    existing: WorkboardCard,
    next: WorkboardCard,
    now: number,
  ): Promise<void> {
    if (
      next.status !== "ready" &&
      next.status !== "running" &&
      next.status !== "review" &&
      next.status !== "done"
    ) {
      return;
    }
    const parents = cardParentIds(next);
    if (parents.length > 0 && !(await this.parentsDone(parents))) {
      throw new Error("card dependencies are not done.");
    }
    if (next.status === "done") {
      return;
    }
    const scheduledAt = next.metadata?.automation?.scheduledAt;
    if ((scheduledAt && scheduledAt > now) || (existing.status === "scheduled" && !scheduledAt)) {
      throw new Error("card is scheduled for later.");
    }
  }

  async delete(
    id: string,
    options: { expectedUpdatedAt?: number } = {},
  ): Promise<WorkboardDeleteResult> {
    return await this.enqueueMutation(async () => {
      const cardId = id.trim();
      const deleted =
        options.expectedUpdatedAt === undefined
          ? await this.store.delete(cardId)
          : await this.store.deleteIfUpdatedAt(cardId, options.expectedUpdatedAt);
      if (!deleted) {
        if (options.expectedUpdatedAt !== undefined) {
          const current = await this.get(cardId);
          if (current) {
            throw new WorkboardCardConflictError(current);
          }
        }
        return { deleted: false };
      }
      for (const entry of await this.subscriptionStore.entries()) {
        if (entry.value.subscription.cardId === cardId) {
          await this.subscriptionStore.delete(entry.key);
        }
      }
      const referenceUpdates = await this.removeReferencesToCard(cardId);
      return {
        deleted: true,
        ...(referenceUpdates.length > 0 ? { referenceUpdates } : {}),
      };
    });
  }

  async addComment(
    id: string,
    input: WorkboardCommentInput,
    scope?: WorkboardMutationScope,
    source?: WorkboardCommentSource,
    /** The posting agent's session; recorded when the comment is a node ticket round's verdict. */
    sessionKey?: string,
  ): Promise<WorkboardCard> {
    const now = Date.now();
    const body = normalizeBoundedString(
      input.body,
      undefined,
      MAX_COMMENT_BODY_CHARS,
      "comment body",
    );
    if (!body) {
      throw new Error("comment body is required.");
    }
    const comment = { id: randomUUID(), body, createdAt: now, ...(source ? { source } : {}) };
    // Best-effort: a key the worktree record cannot hold is skipped, so the verdict still lands.
    const verdictSession =
      sessionKey && sessionKey.length <= MAX_NODE_SESSION_KEY_CHARS ? sessionKey : undefined;
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (existing) => {
          assertCanMutateClaimedCard(existing, scope);
          const verdict = verdictCommentPatch(existing, comment, verdictSession);
          return {
            metadata: {
              ...existing.metadata,
              comments: [...(existing.metadata?.comments ?? []), comment].slice(-MAX_CARD_COMMENTS),
              ...(verdict.automation ? { automation: verdict.automation } : {}),
            },
            ownedReviewDecisions: verdict.reviewDecisions,
          };
        },
        { allowAutomationLaunch: verdictSession !== undefined },
      );
      return result.card;
    });
  }

  async addLink(
    id: string,
    input: WorkboardLinkInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    const now = Date.now();
    const targetCardId = normalizeBoundedString(input.targetCardId, undefined, 120, "link target");
    const url = normalizeBoundedString(input.url, undefined, 2000, "link URL");
    const title = normalizeBoundedString(input.title, undefined, 180, "link title");
    if (!targetCardId && !url) {
      throw new Error("link targetCardId or url is required.");
    }
    const type = normalizeLinkType(input.type, "relates_to");
    if (type === "parent" || type === "child") {
      throw new Error("parent and child dependency links must use linkDependency.");
    }
    const link: WorkboardLink = {
      id: randomUUID(),
      type,
      createdAt: now,
      ...(targetCardId ? { targetCardId } : {}),
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
    };
    return await this.updateMetadata(id, (existing) => {
      assertCanMutateClaimedCard(existing, scope);
      const links = existing.metadata?.links ?? [];
      // A second link of the same type to the same card adds nothing.
      if (
        targetCardId &&
        links.some((entry) => entry.type === type && entry.targetCardId === targetCardId)
      ) {
        return { ...existing.metadata };
      }
      return { ...existing.metadata, links: appendLinkPreservingDependencies(links, link) };
    });
  }

  async linkCards(
    parentId: string,
    childId: string,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(() =>
      this.linkCardsDirect(parentId, childId, Date.now(), { scope }),
    );
  }

  protected async linkCardsDirect(
    parentId: string,
    childId: string,
    now = Date.now(),
    options: { allowStatusOnlyActiveChild?: boolean; scope?: WorkboardMutationScope } = {},
  ): Promise<WorkboardCard> {
    if (parentId.trim() === childId.trim()) {
      throw new Error("parent and child cards must differ.");
    }
    const parent = await this.get(parentId);
    const child = await this.get(childId);
    if (!parent) {
      throw new Error(`card not found: ${parentId}`);
    }
    if (!child) {
      throw new Error(`card not found: ${childId}`);
    }
    assertCanMutateClaimedCard(parent, options.scope);
    assertCanMutateClaimedCard(child, options.scope);
    if (child.status === "done" || child.status === "blocked") {
      const parentIds = [...cardParentIds(child), parent.id].filter(
        (id, index, ids) => ids.indexOf(id) === index,
      );
      if (!(await this.parentsDone(parentIds))) {
        throw new Error("terminal child cards cannot gain incomplete parent dependencies.");
      }
    }
    if (isActiveDependencyTarget(child, { allowStatusOnly: options.allowStatusOnlyActiveChild })) {
      throw new Error("active child cards cannot gain parent dependencies.");
    }
    if (await this.dependsOn(parent.id, child.id)) {
      throw new Error("dependency link would create a cycle.");
    }
    const linkTo = (card: WorkboardCard, targetCardId: string, type: "parent" | "child") => {
      const links = card.metadata?.links ?? [];
      return links.some((link) => link.type === type && link.targetCardId === targetCardId)
        ? links
        : appendLinkPreservingDependencies(links, {
            id: randomUUID(),
            type,
            targetCardId,
            createdAt: now,
          });
    };
    const nextParentLinks = linkTo(parent, child.id, "child");
    const nextChildLinks = linkTo(child, parent.id, "parent");
    await this.updateCard(parent, {
      metadata: { ...parent.metadata, links: nextParentLinks },
    });
    const nextChild = await this.updateCard(child, {
      metadata: { ...child.metadata, links: nextChildLinks },
    });
    return await this.promoteDependencyReady(nextChild);
  }

  protected async parentsDone(parentIds: readonly string[]): Promise<boolean> {
    const statusById = new Map(
      (await this.store.listCardStatuses(parentIds)).map((card) => [card.id, card.status]),
    );
    return parentIds.every((id) => statusById.get(id) === "done");
  }

  protected async dependencyTargetStatus(
    card: WorkboardCard,
    now: number,
    promoteBacklog: boolean,
  ): Promise<WorkboardStatus> {
    if (card.metadata?.archivedAt) {
      return card.status;
    }
    const scheduledAt = card.metadata?.automation?.scheduledAt;
    const parents = cardParentIds(card);
    if (card.status === "scheduled" && !scheduledAt) {
      return "scheduled";
    }
    if (parents.length === 0) {
      if (scheduledAt && scheduledAt > now && isDependencyPromotableStatus(card.status)) {
        return "scheduled";
      }
      return card.status === "scheduled" ? "ready" : card.status;
    }
    // Backlog is parked work: a link or a dispatch pass leaves it there; only a start promotes it.
    if (
      !isDependencyPromotableStatus(card.status) ||
      (card.status === "backlog" && !promoteBacklog)
    ) {
      return card.status;
    }
    const parentsDone = await this.parentsDone(parents.map((parentId) => parentId.trim()));
    if (scheduledAt && scheduledAt > now) {
      return "scheduled";
    }
    return parentsDone ? "ready" : "todo";
  }

  private async dependsOn(cardId: string, targetParentId: string): Promise<boolean> {
    const cards = new Map((await this.list()).map((entry) => [entry.id, entry]));
    const seen = new Set<string>();
    const visit = (id: string): boolean => {
      if (id === targetParentId) {
        return true;
      }
      if (seen.has(id)) {
        return false;
      }
      seen.add(id);
      const card = cards.get(id);
      return Boolean(card && cardParentIds(card).some(visit));
    };
    return visit(cardId);
  }

  protected async recordOrchestrationCandidate(
    card: WorkboardCard,
    now: number,
  ): Promise<WorkboardCard> {
    const result = await this.updateLatestCard(card.id, (current) => ({
      metadata: {
        ...current.metadata,
        workerLogs: [
          ...(current.metadata?.workerLogs ?? []),
          {
            id: randomUUID(),
            level: "info" as const,
            message:
              "Auto orchestration marked this triage card for specification or decomposition.",
            createdAt: now,
          },
        ].slice(-MAX_CARD_WORKER_LOGS),
        workerProtocol: {
          state: "idle" as const,
          updatedAt: now,
          detail: "Awaiting workboard_specify or workboard_decompose.",
        },
      },
    }));
    return result.card;
  }

  protected async promoteDependencyReady(
    card: WorkboardCard,
    now = Date.now(),
    options: { promoteBacklog?: boolean } = {},
  ): Promise<WorkboardCard> {
    const target = await this.dependencyTargetStatus(card, now, options.promoteBacklog === true);
    if (target === card.status) {
      return card;
    }
    return await this.updateCard(card, { status: target });
  }
}

export class WorkboardCardConflictError extends Error {
  constructor(readonly current: WorkboardCard) {
    super("Card changed while you were editing. Review the latest values and retry.");
    this.name = "WorkboardCardConflictError";
  }
}

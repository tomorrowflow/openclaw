import type {
  WorkboardBoardMetadata,
  WorkboardBoardSummary,
  WorkboardCard,
  WorkboardCardCursor,
  WorkboardChange,
  WorkboardClassRung,
  WorkboardListResult,
  WorkboardMergeDigestResult,
  WorkboardMetadata,
  WorkboardOperatorCard,
  WorkboardOrchestrationSettings,
  WorkboardOverviewResult,
  WorkboardSessionPlacement,
  WorkboardSessionsBoard,
  WorkboardSessionsBoardSpec,
  WorkboardStatus,
  WorkboardTrustResult,
} from "@openclaw/workboard-contract";
import { WORKBOARD_STATUSES } from "@openclaw/workboard-contract";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { redactOperatorCard } from "./card-redaction.js";
import { MERGE_DIGEST_DEFAULT_WINDOW_MS, projectWorkboardMergeDigest } from "./merge-digest.js";
import { projectWorkboardOverview } from "./overview.js";
import type {
  PersistedWorkboardAttachment,
  PersistedWorkboardBoard,
  WorkboardCardStore,
  WorkboardChangelogStore,
  WorkboardKeyedStore,
  WorkboardSessionPlacementWrite,
  WorkboardSessionsBoardStore,
  WorkboardSubscriptionStore,
  WorkboardWriteAuthority,
} from "./persistence-types.js";
import { sessionReferenceKeys, type SessionReferenceEdits } from "./sessions-board-references.js";
import type { WorkboardStartHolds } from "./start-hold.js";
import { changesBoardSecrets } from "./store-board-links.js";
import { changesPreviewSecrets, normalizeBoardMetadata } from "./store-board-normalizers.js";
import { compareCards } from "./store-card-helpers.js";
import { normalizeCardKind } from "./store-card-number.js";
import {
  findWorkboardTargetRoute,
  workboardRouteLabels,
  workboardRouteTargets,
} from "./store-constants.js";
import type {
  WorkboardBoardInput,
  WorkboardLinkedCreateInput,
  WorkboardListOptions,
  WorkboardStatsResult,
} from "./store-inputs.js";
import { normalizeBoardId, normalizeBoardIdRequired } from "./store-normalizers.js";
import { readCards } from "./store-read.js";
import { WorkboardStoreRuntime } from "./store-runtime.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import type { WorkboardTargetModelCheck } from "./target-model-policy.js";
import { projectWorkboardTrust } from "./trust-kpis.js";

function emptyBoardSummary(id: string): WorkboardBoardSummary {
  return { id, total: 0, active: 0, archived: 0, byStatus: {} };
}

export class WorkboardBoardNotEmptyError extends Error {
  constructor() {
    super("board still has cards; archive it or move/delete the cards first.");
    this.name = "WorkboardBoardNotEmptyError";
  }
}

export class WorkboardBoardStore extends WorkboardStoreRuntime {
  protected readonly store: WorkboardCardStore;
  protected readonly boardStore: WorkboardKeyedStore<PersistedWorkboardBoard>;
  protected readonly subscriptionStore: WorkboardSubscriptionStore;
  protected readonly attachmentStore: WorkboardKeyedStore<PersistedWorkboardAttachment>;
  protected readonly changelogStore: WorkboardChangelogStore;
  private readonly sessionsBoardStore: WorkboardSessionsBoardStore;
  /** Installed by the plugin entry; tests without model policy leave it unset. */
  checkTargetModel?: WorkboardTargetModelCheck;
  /** Installed by the plugin entry; without it nothing holds starts. */
  startHolds?: WorkboardStartHolds;

  /** Whether the deploy's start hold is on, which pauses an unstarted verifier's readiness clock. */
  async startHeld(now = Date.now()): Promise<boolean> {
    return (await this.startHolds?.current(now)) !== undefined;
  }

  constructor(
    store: WorkboardCardStore,
    stores: {
      boards: WorkboardKeyedStore<PersistedWorkboardBoard>;
      sessionsBoard: WorkboardSessionsBoardStore;
      subscriptions: WorkboardSubscriptionStore;
      attachments: WorkboardKeyedStore<PersistedWorkboardAttachment>;
      changelog: WorkboardChangelogStore;
      ready?: Promise<void>;
      close?: () => void | Promise<void>;
      runWithWriteAuthority?: WorkboardWriteAuthority;
      readWriteToken?: () => string | undefined;
    },
  ) {
    super(stores.close, stores.ready, stores.runWithWriteAuthority, stores.readWriteToken);
    this.store = this.trackCardStore(store);
    this.boardStore = this.track(stores.boards, { sessions: true });
    this.sessionsBoardStore = stores.sessionsBoard;
    this.subscriptionStore = {
      ...this.track(stores.subscriptions, { notifyChanges: false }),
      entries: (options) => this.runOperation(() => stores.subscriptions.entries(options)),
    };
    this.attachmentStore = {
      ...this.track(stores.attachments, { notifyChanges: false }),
      delete: (key) => this.trackMutation(() => stores.attachments.delete(key)),
    };
    const changelog = stores.changelog;
    this.changelogStore = {
      // An entry is board state the header shows, so its write announces a change.
      register: (entry) =>
        this.trackMutation(
          () => changelog.register(entry),
          () => true,
        ),
      lookup: (id) => this.runOperation(() => changelog.lookup(id)),
      entries: (boardId, limit) => this.runOperation(() => changelog.entries(boardId, limit)),
      latestConfirmedHealth: (boardId) =>
        this.runOperation(() => changelog.latestConfirmedHealth(boardId)),
    };
  }

  async list(options: WorkboardListOptions = {}): Promise<WorkboardCard[]> {
    const boardId = normalizeBoardId(options.boardId);
    if (options.lifecycle === true) {
      return readCards(this.store, {
        kind: "lifecycle",
        ...(boardId === undefined ? {} : { boardId }),
      });
    }
    const sessionKey =
      typeof options.sessionKey === "string" && options.sessionKey.trim()
        ? options.sessionKey.trim()
        : undefined;
    const runId =
      typeof options.runId === "string" && options.runId.trim() ? options.runId.trim() : undefined;
    if (sessionKey !== undefined || runId !== undefined) {
      return readCards(this.store, {
        kind: "lifecycle-event",
        ...(sessionKey === undefined ? {} : { sessionKey }),
        ...(runId === undefined ? {} : { runId }),
        ...(boardId === undefined ? {} : { boardId }),
      });
    }
    return readCards(this.store, boardId === undefined ? undefined : { kind: "board", boardId });
  }

  listCards(
    board: unknown,
    sessionKey?: string,
    after?: WorkboardCardCursor,
  ): Promise<
    WorkboardListResult & {
      cards: WorkboardOperatorCard[];
      boards: WorkboardBoardSummary[];
      revision: WorkboardChange & { boardId?: string; sessionKey?: string };
    }
  > {
    return this.runOperation(() => {
      const boardId = normalizeBoardId(board);
      const writeToken = this.refreshWriteReceipt();
      const revision = this.cardsRevision;
      const cacheable = sessionKey === undefined && after === undefined;
      const cached = cacheable ? this.cardLists.get(boardId) : undefined;
      if (cached) {
        return cached;
      }
      const pending: ReturnType<WorkboardBoardStore["listCards"]> = Promise.all([
        this.store.entries({ kind: "page", boardId, sessionKey, after, limit: 101 }),
        this.listBoards(),
        this.startHeld(),
      ])
        .then(([entries, { boards }, startHeld]) => {
          const cards = entries.slice(0, 100).map(({ value }) => value.card);
          const last = cards.at(-1);
          const result = {
            cards: cards.toSorted(compareCards).map((card) => redactOperatorCard(card, startHeld)),
            ...(entries.length > 100 && last
              ? { nextCursor: { position: last.position, createdAt: last.createdAt, id: last.id } }
              : {}),
            boards,
            statuses: WORKBOARD_STATUSES,
            revision: {
              ...revision,
              ...(boardId === undefined ? {} : { boardId }),
              ...(sessionKey === undefined ? {} : { sessionKey }),
            },
          };
          return result;
        })
        .catch((error: unknown) => {
          if (cacheable) {
            this.cardLists.delete(boardId);
          }
          throw error;
        });
      if (writeToken !== undefined && cacheable) {
        this.cardLists.set(boardId, pending);
      }
      return pending;
    });
  }

  listBoards(): Promise<{ boards: WorkboardBoardSummary[] }> {
    return this.runOperation(() => {
      const writeToken = this.refreshWriteReceipt();
      if (this.boardList) {
        return this.boardList;
      }
      const pending = this.readBoardSummaries().catch((error: unknown) => {
        if (this.boardList === pending) {
          this.boardList = undefined;
        }
        throw error;
      });
      if (writeToken !== undefined) {
        this.boardList = pending;
      }
      return pending;
    });
  }

  private async readBoardSummaries(): Promise<{ boards: WorkboardBoardSummary[] }> {
    const boards = new Map<string, WorkboardBoardSummary>();
    for (const entry of await this.boardStore.entries()) {
      const { createdAt: _createdAt, archivedAt, ...board } = entry.value.board;
      boards.set(board.id, {
        ...board,
        total: 0,
        active: 0,
        archived: 0,
        byStatus: {},
        ...(archivedAt ? { archivedAt } : {}),
      });
    }
    const cardAggregates = await this.store.listBoardAggregates();
    for (const aggregate of cardAggregates) {
      const boardId = aggregate.boardId;
      const summary = boards.get(boardId) ?? emptyBoardSummary(boardId);
      summary.total += aggregate.total;
      summary.archived += aggregate.archived;
      summary.active += aggregate.total - aggregate.archived;
      summary.byStatus[aggregate.status] =
        (summary.byStatus[aggregate.status] ?? 0) + aggregate.total;
      summary.updatedAt = Math.max(summary.updatedAt ?? 0, aggregate.updatedAt);
      boards.set(boardId, summary);
    }
    return {
      boards: [...boards.values()].toSorted((a, b) =>
        a.id === "default" ? -1 : b.id === "default" ? 1 : a.id.localeCompare(b.id),
      ),
    };
  }

  async stats(input: WorkboardListOptions = {}, now = Date.now()): Promise<WorkboardStatsResult> {
    const boardId = normalizeBoardId(input.boardId);
    const aggregates = await this.store.listStatsAggregates(boardId);
    const byStatus: Partial<Record<WorkboardStatus, number>> = {};
    const byAgent: Record<string, number> = Object.create(null);
    let oldestReadyAt: number | undefined;
    let updatedAt: number | undefined;
    let archived = 0;
    let total = 0;
    for (const aggregate of aggregates) {
      byStatus[aggregate.status] = (byStatus[aggregate.status] ?? 0) + aggregate.total;
      const agentId = aggregate.agentId ?? "(default)";
      byAgent[agentId] = (byAgent[agentId] ?? 0) + aggregate.total;
      total += aggregate.total;
      archived += aggregate.archived;
      if (aggregate.oldestReadyAt !== undefined) {
        oldestReadyAt = Math.min(oldestReadyAt ?? aggregate.oldestReadyAt, aggregate.oldestReadyAt);
      }
      updatedAt = Math.max(updatedAt ?? 0, aggregate.updatedAt);
    }
    return {
      id: boardId ?? "all",
      total,
      active: total - archived,
      archived,
      byStatus,
      byAgent,
      ...(oldestReadyAt ? { oldestReadyAgeMs: Math.max(0, now - oldestReadyAt) } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }

  /** The board's ID key; its cards are numbered only while it has one. */
  async boardKey(boardId: string): Promise<string | undefined> {
    return (await this.boardOrchestration(boardId))?.key;
  }

  /** A board's live orchestration settings, read where a rung or verifier decision is made. */
  async boardOrchestration(boardId: string): Promise<WorkboardOrchestrationSettings | undefined> {
    return (await this.boardStore.lookup(boardId))?.board.orchestration;
  }

  async trust(input: WorkboardListOptions = {}, now = Date.now()): Promise<WorkboardTrustResult> {
    const boardId = normalizeBoardId(input.boardId);
    const board = boardId ? ((await this.boardOrchestration(boardId)) ?? {}) : undefined;
    return projectWorkboardTrust(await this.list({ boardId }), boardId ?? "all", now, board);
  }

  /** What merged at rung c since `since` (default: the last day), per class. */
  async mergeDigest(
    input: WorkboardListOptions & { since?: number } = {},
    now = Date.now(),
  ): Promise<WorkboardMergeDigestResult> {
    const boardId = normalizeBoardId(input.boardId);
    return projectWorkboardMergeDigest(
      await this.list({ boardId }),
      boardId ?? "all",
      input.since ?? now - MERGE_DIGEST_DEFAULT_WINDOW_MS,
      now,
    );
  }

  /**
   * The Factory overview reads every card in scope: `listCards` pages at 100
   * cards, which would silently drop work from the overview.
   */
  async overview(board: unknown, now = Date.now()): Promise<WorkboardOverviewResult> {
    const boardId = normalizeBoardId(board);
    const [cards, { boards }, startHeld] = await Promise.all([
      this.list({ boardId }),
      this.listBoards(),
      this.startHeld(now),
    ]);
    return projectWorkboardOverview(
      cards.toSorted(compareCards).map((card) => redactOperatorCard(card, startHeld)),
      boards,
      boardId ?? "all",
      now,
    );
  }

  /**
   * New work on a board inherits its assignee and, on a project board, the
   * node target of its first matching label route or else the board default;
   * explicit choices and linked sessions keep theirs.
   */
  protected async withBoardDefaults(
    metadata: WorkboardMetadata,
    input: WorkboardLinkedCreateInput,
    sessionKey: string | undefined,
  ): Promise<{ metadata: WorkboardMetadata; agentId?: string }> {
    const requestedAgentId = normalizeOptionalString(input.agentId);
    if (sessionKey) {
      return { metadata, agentId: requestedAgentId };
    }
    const automation = metadata.automation;
    const orchestration = (await this.boardStore.lookup(automation?.boardId ?? "default"))?.board
      .orchestration;
    const agentId = requestedAgentId ?? orchestration?.defaultAssignee;
    const requestedAutomation = isRecord(input.metadata) ? input.metadata.automation : undefined;
    const workspace = automation?.workspace;
    const labels = workboardRouteLabels({
      labels: normalizeCappedStringList(input.labels, "labels"),
      kind: normalizeCardKind(input.kind),
    });
    const target =
      (isRecord(requestedAutomation) && Object.hasOwn(requestedAutomation, "target")) ||
      (workspace && workspace.kind !== "scratch")
        ? undefined
        : (orchestration?.targetRoutes?.[
            findWorkboardTargetRoute(orchestration.targetRoutes, labels)
          ]?.target ?? orchestration?.defaultTarget);
    return {
      metadata: target ? { ...metadata, automation: { ...automation, target } } : metadata,
      ...(agentId ? { agentId } : {}),
    };
  }

  /**
   * `admin` says the caller holds operator.admin: preview env resolves with the
   * Gateway's authority, so only an admin may change what `up` receives, or
   * the list of secrets the board may reveal, or whether it merges accepted
   * rounds (`mergeAccepted`). `checkNewReferences` vets the
   * session references a new board's scope names before it is saved.
   */
  async upsertBoard(
    input: WorkboardBoardInput,
    caller: {
      admin: boolean;
      checkNewReferences?: (keys: readonly string[]) => Promise<void>;
    } = { admin: false },
  ): Promise<WorkboardBoardMetadata> {
    return await this.enqueueMutation(async () => {
      const id = normalizeBoardIdRequired(input.id);
      const existing = await this.boardStore.lookup(id);
      const board = normalizeBoardMetadata({ ...input, id }, existing?.board);
      if (
        !caller.admin &&
        (changesPreviewSecrets(existing?.board.orchestration, board.orchestration) ||
          changesBoardSecrets(existing?.board.orchestration, board.orchestration))
      ) {
        throw new Error(
          "Changing a board's secrets list, its preview env, or its preview up or env while it has preview env, needs operator.admin.",
        );
      }
      if (
        !caller.admin &&
        existing?.board.orchestration?.mergeAccepted !== board.orchestration?.mergeAccepted
      ) {
        throw new Error("Changing a board's mergeAccepted needs operator.admin.");
      }
      this.assertTargetModelAllowed(input, board);
      if (!existing && caller.checkNewReferences) {
        const keys = sessionReferenceKeys(board);
        if (keys.length) {
          await caller.checkNewReferences(keys);
        }
      }
      await this.boardStore.register(id, { version: 1, board });
      return board.kind === "sessions" ? await this.getSessionsBoard(id) : board;
    });
  }

  /**
   * Sets one class's rung and keeps every other class as stored, so a caller
   * never resends the whole map. The normalizer stamps `since` on a rung
   * change; an explicit `since` restamps the trust window without one. The
   * normalizer validates `entry` like any board save.
   */
  async setClassRung(
    boardId: string,
    taskClass: string,
    entry: Record<string, unknown>,
  ): Promise<Record<string, WorkboardClassRung>> {
    return await this.enqueueMutation(async () => {
      const id = normalizeBoardIdRequired(boardId);
      const existing = await this.boardStore.lookup(id);
      if (!existing) {
        throw new Error(`Workboard board ${id} does not exist.`);
      }
      const classRungs = existing.board.orchestration?.classRungs ?? {};
      const board = normalizeBoardMetadata(
        { id, orchestration: { classRungs: { ...classRungs, [taskClass]: entry } } },
        existing.board,
      );
      await this.boardStore.register(id, { version: 1, board });
      return board.orchestration?.classRungs ?? {};
    });
  }

  /**
   * Moves a class at rung c back to b after a regression of one of its merges
   * (D37); the rung change stamps its `since`. Returns false when the class is
   * no longer at c, so a later regression or the operator's own change wins.
   */
  async demoteClassFromRungC(boardId: string, taskClass: string): Promise<boolean> {
    return await this.enqueueMutation(async () => {
      const existing = await this.boardStore.lookup(boardId);
      const classRungs = existing?.board.orchestration?.classRungs;
      const current = classRungs?.[taskClass];
      if (!existing || !classRungs || current?.rung !== "c") {
        return false;
      }
      const { since: _since, ...kept } = current;
      const board = normalizeBoardMetadata(
        {
          id: boardId,
          orchestration: { classRungs: { ...classRungs, [taskClass]: { ...kept, rung: "b" } } },
        },
        existing.board,
      );
      await this.boardStore.register(boardId, { version: 1, board });
      return true;
    });
  }

  /**
   * Turns `mergeAccepted` off after a regression of a merge the board's merge
   * step made, the way a rung c regression demotes its class; the operator
   * turns it on again with `workboard.boards.upsert`. Returns false when it is
   * already off.
   */
  async stopMergingAccepted(boardId: string): Promise<boolean> {
    return await this.enqueueMutation(async () => {
      const existing = await this.boardStore.lookup(boardId);
      if (!existing?.board.orchestration?.mergeAccepted) {
        return false;
      }
      const board = normalizeBoardMetadata(
        { id: boardId, orchestration: { mergeAccepted: false } },
        existing.board,
      );
      await this.boardStore.register(boardId, { version: 1, board });
      return true;
    });
  }

  /**
   * Checks only writes that set the target or the assignee, so a board saved
   * before its agent's policy changed can still be renamed or archived;
   * dispatch still meets core's refusal for those.
   */
  private assertTargetModelAllowed(input: WorkboardBoardInput, board: WorkboardBoardMetadata) {
    const requested = isRecord(input.orchestration) ? input.orchestration : {};
    const orchestration = board.orchestration;
    if (!this.checkTargetModel || !orchestration) {
      return;
    }
    const assigneeChanged = Object.hasOwn(requested, "defaultAssignee");
    const targets = [
      ...(assigneeChanged || Object.hasOwn(requested, "defaultTarget")
        ? [{ kind: "default", model: orchestration.defaultTarget?.model }]
        : []),
      ...(assigneeChanged || Object.hasOwn(requested, "targetRoutes")
        ? (orchestration.targetRoutes ?? []).flatMap((route) =>
            workboardRouteTargets(route).map((target) => ({
              kind: "route",
              model: target.model,
            })),
          )
        : []),
    ];
    const agentId = orchestration.defaultAssignee;
    for (const { kind, model } of targets) {
      const refusal = model ? this.checkTargetModel({ agentId, model }) : undefined;
      if (refusal) {
        throw new Error(
          `Board ${board.id} ${kind} target model ${model} is not allowed for ${agentId ? `agent ${agentId}` : "the default agent"} (${refusal}). Add it to that agent's modelPolicy.allow or choose an allowed model.`,
        );
      }
    }
  }

  getSessionsBoard(boardId: string): Promise<WorkboardSessionsBoard> {
    return this.runOperation(() => this.sessionsBoardStore.get(normalizeBoardIdRequired(boardId)));
  }

  updateSessionsBoard(
    boardId: string,
    patch: unknown,
    assertCurrent?: () => void,
    referenceEdits?: SessionReferenceEdits,
  ): Promise<WorkboardSessionsBoard> {
    return this.enqueueMutation(
      () =>
        this.trackMutation(
          () =>
            this.sessionsBoardStore.update(
              normalizeBoardIdRequired(boardId),
              patch,
              referenceEdits,
            ),
          () => true,
          true,
        ),
      assertCurrent,
    );
  }

  listSessionPlacements(boardId: string): Promise<WorkboardSessionPlacement[]> {
    return this.runOperation(() =>
      this.sessionsBoardStore.listPlacements(normalizeBoardIdRequired(boardId)),
    );
  }

  repairSessionPlacements(): Promise<{ placements: number; boards: number }> {
    return this.enqueueMutation(() =>
      this.trackMutation(
        () => this.sessionsBoardStore.repairPlacements(),
        (result) => result.placements > 0 || result.boards > 0,
        true,
      ),
    );
  }

  writeSessionPlacement(
    boardId: string,
    placement: WorkboardSessionPlacementWrite,
    options: { expectedSpec: WorkboardSessionsBoardSpec; assertCurrent?: () => void },
  ): Promise<boolean> {
    return this.enqueueMutation(
      () =>
        this.trackMutation(
          () =>
            this.sessionsBoardStore.writePlacement(
              normalizeBoardIdRequired(boardId),
              placement,
              options.expectedSpec,
            ),
          Boolean,
          true,
        ),
      options.assertCurrent,
    );
  }

  async assertCardsBoard(boardId: string): Promise<void> {
    if (
      (await this.boardStore.lookup(normalizeBoardIdRequired(boardId)))?.board.kind === "sessions"
    ) {
      throw new Error("Sessions boards do not hold cards");
    }
  }

  async archiveBoard(id: unknown, archived: unknown = true): Promise<WorkboardBoardMetadata> {
    return await this.upsertBoard({ id, archived });
  }

  async deleteBoard(id: unknown): Promise<{ deleted: boolean }> {
    return await this.enqueueMutation(async () => {
      const boardId = normalizeBoardIdRequired(id);
      if (await this.store.hasCards(boardId)) {
        throw new WorkboardBoardNotEmptyError();
      }
      for (const entry of await this.subscriptionStore.entries({ boardId })) {
        await this.subscriptionStore.delete(entry.key);
      }
      return { deleted: await this.boardStore.delete(boardId) };
    });
  }
}

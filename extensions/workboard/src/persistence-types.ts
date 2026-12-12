import type {
  WorkboardAttachment,
  WorkboardBoardMetadata,
  WorkboardCard,
  WorkboardCardCursor,
  WorkboardChangelogConfirmedHealth,
  WorkboardChangelogEntry,
  WorkboardNotificationSubscription,
  WorkboardSessionPlacement,
  WorkboardSessionsBoard,
  WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import type { SessionReferenceEdits } from "./sessions-board-references.js";
import type {
  WorkboardClaimSlot,
  WorkboardRouteTarget,
  WorkboardSlotFull,
} from "./store-constants.js";

/**
 * Guard the first accepted write (including CAS retries), then allow its settlement.
 * Independently authorized effects need separate scopes; settled scopes cannot be reused.
 */
export type WorkboardWriteAuthority = <T>(
  assertCurrent: () => void,
  run: () => Promise<T>,
) => Promise<T>;

export type PersistedWorkboardCard = {
  version: 1;
  card: WorkboardCard;
};

export type PersistedWorkboardBoard = {
  version: 1;
  board: WorkboardBoardMetadata;
};

export type PersistedWorkboardNotificationSubscription = {
  version: 1;
  subscription: WorkboardNotificationSubscription;
};

export type PersistedWorkboardAttachment = {
  version: 1;
  attachment: WorkboardAttachment;
  contentBase64: string;
};

export type WorkboardKeyedStore<T = PersistedWorkboardCard> = {
  register(key: string, value: T): Promise<void>;
  lookup(key: string): Promise<T | undefined>;
  delete(key: string): Promise<boolean>;
  entries(): Promise<Array<{ key: string; value: T }>>;
};

export type WorkboardSessionPlacementWrite = WorkboardSessionPlacement & {
  source: "operator";
  /** Undefined requires an absent row; otherwise compare the last observed revision. */
  expectedUpdatedAt?: number;
};

export type WorkboardSessionsBoardStore = {
  get(boardId: string): Promise<WorkboardSessionsBoard>;
  update(
    boardId: string,
    patch: unknown,
    referenceEdits?: SessionReferenceEdits,
  ): Promise<WorkboardSessionsBoard>;
  listPlacements(boardId: string): Promise<WorkboardSessionPlacement[]>;
  repairPlacements(): Promise<{ placements: number; boards: number }>;
  writePlacement(
    boardId: string,
    placement: WorkboardSessionPlacementWrite,
    expectedSpec: WorkboardSessionsBoardSpec,
  ): Promise<boolean>;
};

export type WorkboardChangelogStore = {
  /** Writes a new entry, or an existing one with the operator's edit. */
  register(entry: WorkboardChangelogEntry): Promise<void>;
  lookup(id: string): Promise<WorkboardChangelogEntry | undefined>;
  /** A board's entries, newest window first. */
  entries(boardId: string, limit: number): Promise<WorkboardChangelogEntry[]>;
  latestConfirmedHealth(boardId: string): Promise<WorkboardChangelogConfirmedHealth | undefined>;
};

export type WorkboardSubscriptionStore = Omit<
  WorkboardKeyedStore<PersistedWorkboardNotificationSubscription>,
  "entries"
> & {
  entries(options?: {
    boardId?: string;
    cardId?: string;
  }): Promise<Array<{ key: string; value: PersistedWorkboardNotificationSubscription }>>;
};

type WorkboardBoardCardAggregate = {
  boardId: string;
  status: WorkboardCard["status"];
  total: number;
  archived: number;
  updatedAt: number;
};

export type WorkboardCardStatsAggregate = {
  status: WorkboardCard["status"];
  agentId: string | undefined;
  total: number;
  archived: number;
  updatedAt: number;
  oldestReadyAt: number | undefined;
};

/** `placed`: the claim succeeded on another of its route's nodes, written to the card's target. */
export type WorkboardSlotClaimResult =
  | "updated"
  | "conflict"
  | WorkboardSlotFull
  | { placed: WorkboardRouteTarget };

export type WorkboardCardReadScope =
  | {
      kind: "page";
      boardId?: string;
      sessionKey?: string;
      after?: WorkboardCardCursor;
      limit: number;
    }
  | { kind: "board"; boardId: string }
  | { kind: "session"; sessionKey: string }
  | { kind: "session-links"; sessionKey: string; boardId?: string }
  | {
      kind: "worker-context";
      cardId: string;
      boardId: string;
      agentId?: string;
      parentIds: readonly string[];
    };

export type WorkboardCardStore = Omit<WorkboardKeyedStore, "entries"> & {
  entries(
    scope?: WorkboardCardReadScope,
  ): Promise<Array<{ key: string; value: PersistedWorkboardCard }>>;
  registerIfAbsent(key: string, value: PersistedWorkboardCard): Promise<boolean>;
  registerIfUpdatedAt(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
  ): Promise<boolean>;
  deleteIfUpdatedAt(key: string, expectedUpdatedAt: number): Promise<boolean>;
  claimIfSlotAvailable(
    key: string,
    value: PersistedWorkboardCard,
    expectedUpdatedAt: number,
    slot: WorkboardClaimSlot,
    now: number,
  ): Promise<WorkboardSlotClaimResult>;
  findCardIdsByPrefix(prefix: string): Promise<string[]>;
  listCardStatuses(ids: readonly string[]): Promise<Array<{ id: string; status: string }>>;
  listBoardAggregates(): Promise<WorkboardBoardCardAggregate[]>;
  listStatsAggregates(boardId?: string): Promise<WorkboardCardStatsAggregate[]>;
  hasCards(boardId: string): Promise<boolean>;
};

export type WorkboardPersistence = {
  cards: WorkboardCardStore;
  boards: WorkboardKeyedStore<PersistedWorkboardBoard>;
  sessionsBoard: WorkboardSessionsBoardStore;
  subscriptions: WorkboardSubscriptionStore;
  attachments: WorkboardKeyedStore<PersistedWorkboardAttachment>;
  changelog: WorkboardChangelogStore;
};

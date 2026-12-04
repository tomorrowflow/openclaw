import type {
  WorkboardCard,
  WorkboardSecurityBoard,
  WorkboardSecurityCardRead,
  WorkboardSecurityObservation,
  WorkboardSecuritySummary,
} from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawPluginApi, OpenClawPluginService } from "../api.js";
import { respondError } from "./gateway.js";
import {
  createSecObserveClient,
  groupSecurityObservations,
  type SecObserveConfig,
  type SecurityGroup,
} from "./secobserve.js";
import {
  reconcileSecurityBoard,
  secObserveObservationUrl,
  secObserveProductUrl,
} from "./security-reconcile.js";
import { cardBoardId } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

const SECURITY_POLL_START_DELAY_MS = 60_000;
const SECURITY_POLL_INTERVAL_MS = 30 * 60_000;

const RANK = { failed: 0, error: 1, disabled: 2, passed: 3, not_onboarded: 4 } as const;

function boardRank(board: WorkboardSecurityBoard): number {
  return RANK[board.state === "onboarded" ? board.gate : board.state];
}

/** Worst first: failing gates by blocking count, then errors, disabled and passing gates, then boards without a product. */
function worstFirst(left: WorkboardSecurityBoard, right: WorkboardSecurityBoard): number {
  const blocking = (board: WorkboardSecurityBoard) =>
    board.state === "onboarded" ? board.blocking : 0;
  return (
    boardRank(left) - boardRank(right) ||
    blocking(right) - blocking(left) ||
    left.boardId.localeCompare(right.boardId)
  );
}

type SecuritySnapshot = {
  polledAt?: number;
  error?: string;
  boards: WorkboardSecurityBoard[];
  /** Keyed by board id and group key, which names the product. */
  groups: Map<string, SecurityGroup>;
};

const groupSlot = (boardId: string, key: string) => `${boardId}\n${key}`;

export type WorkboardSecurityReader = {
  summary(): WorkboardSecuritySummary;
  card(card: WorkboardCard): WorkboardSecurityCardRead;
};

/**
 * Polls SecObserve for each board's product and mirrors its gate-failing
 * groups as `triage` cards. SecObserve owns the findings: the poll never
 * writes to it and never moves a card. The last poll's projection serves the
 * read-only summary and card reads until the next poll replaces it.
 */
export function createWorkboardSecurityService(params: {
  store: Pick<
    WorkboardStore,
    "listBoards" | "list" | "create" | "addComment" | "update" | "runOperation"
  >;
  config: SecObserveConfig | undefined;
  token: () => string | undefined;
  fetch?: typeof fetch;
}): OpenClawPluginService &
  WorkboardSecurityReader & { poll(signal?: AbortSignal): Promise<void> } {
  const { store, config } = params;
  let snapshot: SecuritySnapshot = { boards: [], groups: new Map() };

  const poll = async (signal?: AbortSignal) => {
    if (!config) {
      return;
    }
    const token = params.token();
    if (!token) {
      snapshot = {
        polledAt: Date.now(),
        error:
          "The SecObserve token is unavailable. Set plugins.entries.workboard.config.security.secobserve.token to a SecretRef.",
        boards: [],
        groups: new Map(),
      };
      return;
    }
    const client = createSecObserveClient({
      apiUrl: config.apiUrl,
      token,
      ...(signal ? { signal } : {}),
      ...(params.fetch ? { fetch: params.fetch } : {}),
    });
    const groups: SecuritySnapshot["groups"] = new Map();
    const pollBoard = async (
      boardId: string,
      productName: string,
    ): Promise<WorkboardSecurityBoard> => {
      const product = await client.product(productName);
      if (!product) {
        return { boardId, productName, state: "not_onboarded" };
      }
      const observations = await client.failingObservations(product);
      const productGroups = groupSecurityObservations(product.name, observations);
      await store.runOperation(async () => {
        const actions = reconcileSecurityBoard({
          boardId,
          product,
          groups: productGroups,
          cards: await store.list({ boardId }),
          uiUrl: config.uiUrl,
          now: Date.now(),
        });
        for (const action of actions) {
          if (action.kind === "create") {
            await store.create(action.input);
          } else {
            // Comment first: a crash before the record lands repeats the comment rather than losing it.
            await store.addComment(action.cardId, { body: action.body });
            await store.update(action.cardId, {
              metadata: { automation: { security: action.finding } },
            });
          }
        }
      });
      for (const group of productGroups) {
        groups.set(groupSlot(boardId, group.key), group);
      }
      return {
        boardId,
        productName,
        state: "onboarded",
        productUrl: secObserveProductUrl(config.uiUrl, product.id),
        gate: product.gate,
        counts: product.counts,
        blocking: observations.length,
      };
    };
    const boards: WorkboardSecurityBoard[] = [];
    for (const board of (await store.listBoards()).boards) {
      if (board.archivedAt || board.kind === "sessions") {
        continue;
      }
      const productName = config.productOverrides[board.id] ?? board.id;
      try {
        boards.push(await pollBoard(board.id, productName));
      } catch (error) {
        // The board's cards stay as they were: a failed read is never a resolution.
        boards.push({
          boardId: board.id,
          productName,
          state: "error",
          error: formatErrorMessage(error),
        });
      }
    }
    snapshot = { polledAt: Date.now(), boards: boards.toSorted(worstFirst), groups };
  };

  return {
    id: "workboard-security",
    start(ctx) {
      if (!config) {
        return;
      }
      const scheduler = ctx.scheduler;
      scheduler?.schedule({
        id: "workboard-secobserve-poll",
        delayMs: SECURITY_POLL_START_DELAY_MS,
        everyMs: SECURITY_POLL_INTERVAL_MS,
        run: () =>
          poll(scheduler.signal).catch((error: unknown) =>
            ctx.logger.warn(`workboard: SecObserve poll failed: ${formatErrorMessage(error)}`),
          ),
      });
    },
    poll,
    summary() {
      if (!config) {
        return { enabled: false };
      }
      const { polledAt, error, boards } = snapshot;
      return {
        enabled: true,
        ...(polledAt === undefined ? {} : { polledAt }),
        ...(error ? { error } : {}),
        boards,
      };
    },
    card(card) {
      const finding = card.metadata?.automation?.security;
      if (!config || !finding) {
        throw new Error("This card does not follow a SecObserve finding.");
      }
      const live = snapshot.groups.get(groupSlot(cardBoardId(card), finding.key));
      return {
        finding,
        productUrl: secObserveProductUrl(config.uiUrl, finding.productId),
        observations: (live?.observations ?? []).map((observation) => {
          const row: WorkboardSecurityObservation = {
            id: observation.id,
            url: secObserveObservationUrl(config.uiUrl, observation.id),
            location: observation.location,
            severity: observation.severity,
            status: observation.status,
            firstSeen: observation.firstSeen,
            lastSeen: observation.lastSeen,
          };
          if (observation.sourceUrl) {
            row.sourceUrl = observation.sourceUrl;
          }
          return row;
        }),
        ...(snapshot.polledAt === undefined ? {} : { polledAt: snapshot.polledAt }),
      };
    },
  };
}

/** The read-only operator.read Gateway methods over the last poll. */
export function registerWorkboardSecurityMethods(options: {
  api: Pick<OpenClawPluginApi, "registerGatewayMethod">;
  store: Pick<WorkboardStore, "get" | "runOperation">;
  security: WorkboardSecurityReader;
}): void {
  const { api, store, security } = options;
  const read = (method: string, handler: (input: Record<string, unknown>) => unknown) =>
    api.registerGatewayMethod(
      method,
      async (request) => {
        try {
          await store.runOperation(async () =>
            request.respond(true, await handler(request.params ?? {})),
          );
        } catch (error) {
          respondError(request.respond, error);
        }
      },
      { scope: "operator.read" },
    );
  read("workboard.security.summary", () => security.summary());
  read("workboard.security.card", async (input) => {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    const card = id ? await store.get(id) : undefined;
    if (!card) {
      throw new Error(`card not found: ${id}`);
    }
    return security.card(card);
  });
}

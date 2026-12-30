import type {
  WorkboardBoardSummary,
  WorkboardCard,
  WorkboardCommentSource,
} from "@openclaw/workboard-contract";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { isCronSessionKey } from "openclaw/plugin-sdk/routing";
import type { OpenClawPluginService } from "../api.js";
import { workboardCardStage } from "./card-stage.js";
import { nodeTicketTarget } from "./node-ticket.js";
import { cardBoardId } from "./store-card-helpers.js";
import { MAX_CARDS, workboardOperatorDecides } from "./store-constants.js";
import type { WorkboardStore } from "./store.js";

const WORKBOARD_AUTOMATION_NUDGE_DEBOUNCE_MS = 60_000;
// Re-runs one cooldown apart while the job is still busy: covers an automation
// turn of 15 minutes, the longest the board jobs allow.
const WORKBOARD_AUTOMATION_NUDGE_MAX_RERUNS = 15;
// The sweep backs up event nudges lost to a restart or a dropped hook, so a
// board's job schedule can stay long while waiting work still runs within the hour.
const WORKBOARD_AUTOMATION_SWEEP_START_DELAY_MS = 5 * 60_000;
const WORKBOARD_AUTOMATION_SWEEP_INTERVAL_MS = 60 * 60_000;

type WorkboardAutomationNudgeInput = {
  cards: readonly WorkboardCard[];
  sessionKey?: string;
  /**
   * An operator comment can ask anything of the automation, so it runs it and
   * the board's operator delegate job, except on a node ticket that holds it
   * (see `commentLeftToNodeTicket`).
   */
  operatorComment?: boolean;
  /**
   * An agent's `Verdict:` comment, which can make a round the operator decides
   * ready: it runs the board's operator delegate job instead, unless the
   * delegate posted it.
   */
  verdictBy?: WorkboardCommentSource;
  /** A node ticket PR recorded merged, which can unblock the board's next work: runs its operator delegate job only. */
  merged?: boolean;
};

/** Which of a board's jobs a nudge runs: its automation, or its operator delegate's. */
type NudgeRole = "automation" | "delegate";

type NudgeBoard = Pick<WorkboardBoardSummary, "id" | "automationJobId" | "orchestration">;

type WorkboardAutomationNudgeService = OpenClawPluginService & {
  stop: () => void;
  nudge: (input: WorkboardAutomationNudgeInput) => Promise<void>;
};

type PendingBoardNudge = {
  timer?: ReturnType<typeof setTimeout>;
  rerun?: boolean;
  /** Whether the rerun waits for a node ticket that needs the automation. */
  rerunGated?: boolean;
  rerunCount: number;
};

type NudgeOwner = Pick<Parameters<OpenClawPluginService["start"]>[0], "logger" | "getCron">;

type WorkboardAutomationNudgeState = {
  owner?: NudgeOwner;
  pendingByBoard: Map<string, PendingBoardNudge>;
};

const WORKBOARD_AUTOMATION_NUDGE_STATE_KEY = Symbol.for("openclaw.workboard.automationNudgeState");

function clearPendingBoardNudges(state: WorkboardAutomationNudgeState): void {
  for (const pending of state.pendingByBoard.values()) {
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
  }
  state.pendingByBoard.clear();
}

function getWorkboardAutomationNudgeState(): WorkboardAutomationNudgeState {
  return resolveGlobalSingleton<WorkboardAutomationNudgeState>(
    WORKBOARD_AUTOMATION_NUDGE_STATE_KEY,
    () => ({ pendingByBoard: new Map() }),
    (state) => {
      state.owner = undefined;
      clearPendingBoardNudges(state);
    },
  );
}

function isCronOriginSession(sessionKey: string | undefined): boolean {
  const normalized = sessionKey?.trim();
  return normalized?.startsWith("cron:") === true || isCronSessionKey(normalized);
}

/**
 * Whether a node ticket waits on the board automation: questions not yet
 * escalated, or an imported round whose verifications ended without a verdict.
 * Every other node ticket turn end (a running round, a verdict awaiting the
 * operator) would only wake a review job that finds nothing to do.
 */
function nodeTicketNeedsAutomation(card: WorkboardCard, startHeld: boolean): boolean {
  const stage = workboardCardStage(card, Date.now(), startHeld);
  switch (stage?.kind) {
    case "questions":
      return stage.escalatedAt === undefined;
    case "reviewing":
      return true;
    case "review_incomplete":
      return stage.missing.includes("verdict");
    default:
      return false;
  }
}

async function boardNeedsAutomation(store: WorkboardStore, boardId: string): Promise<boolean> {
  const [cards, startHeld] = await Promise.all([store.list({ boardId }), store.startHeld()]);
  return cards.some((card) => nodeTicketNeedsAutomation(card, startHeld));
}

/** Whether a node ticket's round waits for the operator's decision, which the board's delegate may make. */
function roundWaitsOnDelegate(board: NudgeBoard, card: WorkboardCard, startHeld: boolean): boolean {
  const stage = workboardCardStage(card, Date.now(), startHeld)?.kind;
  const worktree = nodeTicketTarget(card)?.worktree;
  return (
    (stage === "awaiting_review" || stage === "review_incomplete") &&
    worktree !== undefined &&
    workboardOperatorDecides(board.orchestration, card.labels, worktree.rung)
  );
}

function roleJob(board: NudgeBoard, role: NudgeRole): string | undefined {
  return role === "delegate"
    ? board.orchestration?.operatorDelegate?.automationJobId
    : board.automationJobId;
}

/**
 * Whether an operator comment on a node ticket is left to the ticket rather
 * than to the board automation: the next round's brief carries it, whether
 * the ticket is running (a round ending in review or questions) or handed off
 * a round and waits in todo or ready. Accepted edge cases: a request to the
 * automation written there (research, a follow-up card) waits for its next
 * run, and a running round that ends blocked or grilling leaves the comment
 * only in the brief's shortened recent comments.
 */
function commentLeftToNodeTicket(card: WorkboardCard): boolean {
  const target = nodeTicketTarget(card);
  return (
    target !== undefined &&
    (card.status === "running" ||
      ((card.status === "todo" || card.status === "ready") &&
        target.worktree?.handoff !== undefined))
  );
}

export function createWorkboardAutomationNudgeService(params: {
  store: WorkboardStore;
}): WorkboardAutomationNudgeService {
  let serviceOwner: NudgeOwner | undefined;

  const nudgeBoard = async (
    boardId: string,
    role: NudgeRole,
    jobId: string,
    owner: NudgeOwner,
    rerunCount: number,
    gated: boolean,
  ) => {
    const state = getWorkboardAutomationNudgeState();
    if (state.owner !== owner) {
      return;
    }
    // The delegate's job keeps a debounce of its own beside the board's job.
    const key = role === "delegate" ? `${boardId}\u0000delegate` : boardId;
    const existing = state.pendingByBoard.get(key);
    if (existing) {
      // A node ticket's done report nudges at agent_end, and its import reaches
      // review moments later; the automation must still see the review.
      existing.rerunGated = (existing.rerunGated ?? true) && gated;
      existing.rerun = true;
      return;
    }
    if (state.pendingByBoard.size >= MAX_CARDS) {
      owner.logger.warn(
        `workboard automation nudge skipped for board ${boardId}: debounce map full`,
      );
      return;
    }
    const pending: PendingBoardNudge = { rerunCount };
    const expiresAt = performance.now() + WORKBOARD_AUTOMATION_NUDGE_DEBOUNCE_MS;
    state.pendingByBoard.set(key, pending);
    try {
      const enqueueRun = owner.getCron?.()?.enqueueRun;
      if (!enqueueRun) {
        throw new Error("Workboard automation scheduler is unavailable");
      }
      // Read the board now, not the event's card: lifecycle hooks pass the card
      // as it was before their write.
      if (gated && !(await boardNeedsAutomation(params.store, boardId))) {
        // Debug: the hourly sweep finds most boards idle.
        owner.logger.debug?.(
          `workboard automation nudge skipped for board ${boardId}: no node ticket waits on job ${jobId}`,
        );
        return;
      }
      const result = await enqueueRun(jobId, "if-enabled");
      if (!result.ok || ("ran" in result && !result.ran)) {
        const reason = "reason" in result ? result.reason : "not-run";
        // The busy run may have read the board before this event's card changed.
        if (reason === "already-running" && rerunCount < WORKBOARD_AUTOMATION_NUDGE_MAX_RERUNS) {
          pending.rerun = true;
          pending.rerunGated = gated;
        }
        owner.logger.warn(
          `workboard automation nudge skipped for board ${boardId}: job ${jobId} ${reason}`,
        );
        return;
      }
      const runId = "runId" in result ? result.runId : undefined;
      owner.logger.info(
        `workboard automation nudge requested for board ${boardId}: job ${jobId}${runId ? ` run ${runId}` : ""}`,
      );
    } catch (error) {
      owner.logger.warn(`workboard automation nudge failed for board ${boardId}: ${String(error)}`);
    } finally {
      if (state.owner === owner && state.pendingByBoard.get(key) === pending) {
        pending.timer = setTimeout(
          () => {
            if (state.pendingByBoard.get(key) === pending) {
              state.pendingByBoard.delete(key);
              if (pending.rerun) {
                // Reread the board: its automation may have changed or gone meanwhile.
                void nudgeBoards(
                  new Map([[boardId, pending.rerunGated !== false]]),
                  owner,
                  pending.rerunCount + 1,
                  role,
                );
              }
            }
          },
          Math.max(0, expiresAt - performance.now()),
        );
        pending.timer.unref?.();
      }
    }
  };

  /** Each board with whether its nudge waits for a node ticket that needs it. */
  const nudgeBoards = async (
    gatedByBoard: ReadonlyMap<string, boolean>,
    owner: NudgeOwner,
    rerunCount: number,
    role: NudgeRole = "automation",
  ) => {
    try {
      const boards = new Map((await params.store.listBoards()).boards.map((b) => [b.id, b]));
      await Promise.all(
        [...gatedByBoard].flatMap(([boardId, gated]) => {
          const board = boards.get(boardId);
          const jobId = board && roleJob(board, role);
          return jobId ? [nudgeBoard(boardId, role, jobId, owner, rerunCount, gated)] : [];
        }),
      );
    } catch (error) {
      owner.logger.warn(`workboard automation nudge failed: ${String(error)}`);
    }
  };

  /**
   * Runs the delegate job of each card's board whose round the verdict made
   * ready for a decision the delegate may make. Accepted edge case: a verdict
   * posted before its round's verification ended nudges nothing, and the
   * delegate job's own schedule picks the round up.
   */
  const nudgeDelegates = async (
    cards: readonly WorkboardCard[],
    verdictBy: WorkboardCommentSource,
    owner: NudgeOwner,
  ) => {
    try {
      const boards = new Map((await params.store.listBoards()).boards.map((b) => [b.id, b]));
      const startHeld = await params.store.startHeld();
      await Promise.all(
        cards.flatMap((card) => {
          const board = boards.get(cardBoardId(card));
          const delegate = board?.orchestration?.operatorDelegate;
          return board &&
            delegate?.automationJobId &&
            verdictBy !== `agent:${delegate.agentId}` &&
            roundWaitsOnDelegate(board, card, startHeld)
            ? [nudgeBoard(board.id, "delegate", delegate.automationJobId, owner, 0, false)]
            : [];
        }),
      );
    } catch (error) {
      owner.logger.warn(`workboard delegate nudge failed: ${String(error)}`);
    }
  };

  /**
   * Nudges every board whose node tickets wait on its automation. A board with
   * a nudge in flight or cooling down was just handled, and a sweep gets no
   * busy-job reruns: the next sweep is its retry.
   */
  const sweep = async (owner: NudgeOwner) => {
    const state = getWorkboardAutomationNudgeState();
    try {
      const { boards } = await params.store.listBoards();
      await Promise.all(
        boards.flatMap((board) =>
          board.automationJobId && !state.pendingByBoard.has(board.id)
            ? [
                nudgeBoard(
                  board.id,
                  "automation",
                  board.automationJobId,
                  owner,
                  WORKBOARD_AUTOMATION_NUDGE_MAX_RERUNS,
                  true,
                ),
              ]
            : [],
        ),
      );
    } catch (error) {
      owner.logger.warn(`workboard automation sweep failed: ${String(error)}`);
    }
  };

  return {
    id: "workboard-automation-nudge",
    start(ctx) {
      const state = getWorkboardAutomationNudgeState();
      clearPendingBoardNudges(state);
      const owner = { logger: ctx.logger, getCron: ctx.getCron };
      state.owner = serviceOwner = owner;
      // The service scheduler cancels the sweep when this service stops.
      ctx.scheduler?.schedule({
        id: "workboard-automation-sweep",
        delayMs: WORKBOARD_AUTOMATION_SWEEP_START_DELAY_MS,
        everyMs: WORKBOARD_AUTOMATION_SWEEP_INTERVAL_MS,
        run: () => sweep(owner),
      });
    },
    stop() {
      const state = getWorkboardAutomationNudgeState();
      if (state.owner !== serviceOwner) {
        return;
      }
      state.owner = serviceOwner = undefined;
      clearPendingBoardNudges(state);
    },
    async nudge(input) {
      const state = getWorkboardAutomationNudgeState();
      const owner = state.owner;
      const startHeld = await params.store.startHeld();
      // Only the operator answers a grilling question, and nobody reviews a probe,
      // so neither gives the automation anything to do.
      const cards = input.cards.filter(
        (card) =>
          workboardCardStage(card, Date.now(), startHeld)?.kind !== "grilling" &&
          !card.metadata?.automation?.probe,
      );
      if (!owner || isCronOriginSession(input.sessionKey) || cards.length === 0) {
        return;
      }
      if (input.verdictBy) {
        await nudgeDelegates(cards, input.verdictBy, owner);
        return;
      }
      if (input.merged) {
        await nudgeBoards(
          new Map(cards.map((card) => [cardBoardId(card), false])),
          owner,
          0,
          "delegate",
        );
        return;
      }
      // Only node ticket turn ends and comments a node ticket holds are gated: any other card's
      // event may be what its board's automation (categorizing, triage) is for.
      const gatedByBoard = new Map<string, boolean>();
      for (const card of cards) {
        const boardId = cardBoardId(card);
        const gated = input.operatorComment
          ? commentLeftToNodeTicket(card)
          : nodeTicketTarget(card) !== undefined;
        gatedByBoard.set(boardId, (gatedByBoard.get(boardId) ?? true) && gated);
      }
      const delegateBoards = new Map(
        cards.flatMap((card) =>
          input.operatorComment && !commentLeftToNodeTicket(card)
            ? [[cardBoardId(card), false] as const]
            : [],
        ),
      );
      await Promise.all([
        nudgeBoards(gatedByBoard, owner, 0),
        nudgeBoards(delegateBoards, owner, 0, "delegate"),
      ]);
    },
  };
}

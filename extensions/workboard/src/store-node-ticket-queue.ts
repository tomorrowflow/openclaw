import type { WorkboardCard, WorkboardStartRequestSource } from "@openclaw/workboard-contract";
import { formatUsageLimitReset, nodeTicketStartRequestPatch } from "./node-ticket-start-queue.js";
import {
  NODE_TICKET_SETTLED_WITHOUT_REPORT,
  nodeTicketReopen,
  nodeTicketTarget,
} from "./node-ticket.js";
import { cardBoardId } from "./store-card-helpers.js";
import { workboardClassRung } from "./store-constants.js";
import { WorkboardWorkflowStore } from "./store-workflow.js";

const AGENT_START_WINDOW_MS = 24 * 60 * 60 * 1000;
const OPERATOR_TAKES_OVER: ReadonlySet<WorkboardStartRequestSource> = new Set([
  "agent",
  "merge_wait",
]);

/**
 * True when the card's last round ended on the idle sweep's block and nothing
 * reported after it. A late report on the stale running card blocks it again,
 * which keeps the sweep's attempt error but adds its own block comment, and a
 * done or report-only round records proof.
 */
function settledWithoutReport(card: WorkboardCard): boolean {
  const attempt = card.metadata?.attempts?.at(-1);
  if (attempt?.error !== NODE_TICKET_SETTLED_WITHOUT_REPORT) {
    return false;
  }
  const notice = card.metadata?.comments?.findLast((comment) => !comment.source);
  return (
    notice?.body === NODE_TICKET_SETTLED_WITHOUT_REPORT &&
    !card.metadata?.proof?.some((proof) => proof.createdAt >= attempt.startedAt)
  );
}

export class WorkboardNodeTicketQueueStore extends WorkboardWorkflowStore {
  /**
   * Queues a node ticket's start that has to wait, with the notice that
   * says what it waits for, in one write. A queued card keeps its first
   * request so its place in line holds; the operator's Start takes over an
   * agent's or a merge wait's request, so the card then runs through the
   * deploy's start hold. Queueing a backlog card moves it to
   * todo in the same write, so moving it back to backlog stays the way to
   * cancel. A reopened ticket's request names the reopen as its source,
   * whoever asked for the start.
   */
  async requestNodeTicketStart(
    id: string,
    input: {
      source: Extract<WorkboardStartRequestSource, "operator" | "merge_wait">;
      notice: (card: WorkboardCard) => string;
      /** The operator pressed Start, which takes over an agent's or a merge wait's request. */
      operatorStart: boolean;
    },
  ): Promise<{ card: WorkboardCard; queued: boolean }> {
    return await this.enqueueMutation(async () => {
      const now = Date.now();
      const result = await this.updateLatestCard(
        id,
        (card) =>
          card.startRequest
            ? input.operatorStart && OPERATOR_TAKES_OVER.has(card.startRequest.source)
              ? {
                  status: card.status,
                  ownedStartRequest: { ...card.startRequest, source: "operator" },
                }
              : undefined
            : nodeTicketStartRequestPatch(
                card.status === "backlog" ? { ...card, status: "todo" } : card,
                { requestedAt: now, source: nodeTicketReopen(card, now) ? "reopen" : input.source },
                input.notice,
                now,
              ),
        { allowAutomationLaunch: true },
      );
      return {
        card: result.card,
        queued: Boolean(result.card.startRequest),
      };
    });
  }

  /**
   * Queues an agent's start of a node ticket's first round, or a restart of a
   * first round whose session settled without any report, within its board's
   * `agentStarts` grant: the agent it names, a class at one of its rungs, and
   * at most `perDay` starts in any 24 hours. The queue starts it like the
   * operator's queued Start; `agentStart` stays on the card so the trust KPIs
   * can tell who started it. An agent start of a queued card changes nothing.
   */
  async requestAgentNodeTicketStart(id: string, agentId: string): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const now = Date.now();
      const card = await this.requireCard(id);
      const boardId = cardBoardId(card);
      const orchestration = await this.boardOrchestration(boardId);
      const grant = orchestration?.agentStarts;
      if (grant?.agentId !== agentId) {
        throw new Error(
          `Board ${boardId} does not let ${agentId} start node tickets; the operator grants that with the board's orchestration.agentStarts.`,
        );
      }
      if (card.startRequest) {
        return card;
      }
      // Backlog is the operator's: an agent starts only a card the operator moved to todo or ready.
      if (card.status === "backlog") {
        throw new Error(
          "This card is in backlog; an agent starts only cards the operator moved to todo or ready.",
        );
      }
      const target = nodeTicketTarget(card);
      if (!target) {
        throw new Error("Only node tickets start through the start queue.");
      }
      const worktree = target.worktree;
      if (worktree?.stopRequestedAt !== undefined) {
        throw new Error("The operator stopped this round; only the operator restarts it.");
      }
      if (
        worktree &&
        (worktree.handoff ||
          worktree.rework ||
          worktree.feedback ||
          worktree.questions ||
          worktree.grill ||
          worktree.rounds?.length)
      ) {
        throw new Error(
          "This ticket's round reported; the operator or its review decides the next round, not an agent start.",
        );
      }
      if (worktree && !settledWithoutReport(card)) {
        throw new Error(
          "This ticket's round did not end in a session that settled without a report; only the operator restarts it.",
        );
      }
      const rung = workboardClassRung(orchestration, card.labels)?.rung ?? "a";
      if (!grant.rungs.includes(rung)) {
        throw new Error(
          `Board ${boardId} lets ${agentId} start classes at rung ${grant.rungs.join(" or ")}; this card's class is at rung ${rung}.`,
        );
      }
      const since = now - AGENT_START_WINDOW_MS;
      // A restart replaces the card's agentStart, so its earlier starts count by their notices.
      const notice = `Started by ${agentId} (agent start `;
      const recent = (await this.list({ boardId }))
        .flatMap((entry) => {
          const start = entry.metadata?.automation?.agentStart;
          const times = new Set(
            (entry.metadata?.comments ?? []).flatMap((comment) =>
              !comment.source && comment.body.startsWith(notice) ? [comment.createdAt] : [],
            ),
          );
          if (start?.agentId === agentId) {
            times.add(start.requestedAt);
          }
          return [...times].filter((at) => at > since);
        })
        .toSorted((a, b) => a - b);
      const freesNext = recent[recent.length - grant.perDay];
      if (freesNext !== undefined) {
        throw new Error(
          `Board ${boardId} allows ${agentId} ${grant.perDay} starts in 24 hours, and all are used; the next one is possible after ${formatUsageLimitReset(freesNext + AGENT_START_WINDOW_MS)}.`,
        );
      }
      const result = await this.updateLatestCard(
        id,
        (current) => {
          // The patch carries the card's automation, so the queued card brings agentStart along.
          const queued: WorkboardCard = {
            ...current,
            metadata: {
              ...current.metadata,
              automation: {
                ...current.metadata?.automation,
                agentStart: { agentId, requestedAt: now },
              },
            },
          };
          return nodeTicketStartRequestPatch(
            queued,
            { requestedAt: now, source: "agent" },
            () =>
              `Started by ${agentId} (agent start ${recent.length + 1} of ${grant.perDay} in 24 hours) through the start queue.`,
            now,
          );
        },
        { allowAutomationLaunch: true },
      );
      if (!result.card.startRequest) {
        throw new Error(
          `Card cannot start from ${result.card.status}; it needs to be in todo or ready, unclaimed.`,
        );
      }
      return result.card;
    });
  }

  /**
   * Changes the model a node ticket runs on. Each start passes the target's
   * model to the session, so the next start applies it; the worktree, node and
   * repo stay as they are. A running card keeps its model until it stops.
   */
  async setTargetModel(id: string, model: string): Promise<WorkboardCard> {
    const requested = model.trim();
    if (!requested.includes("/")) {
      throw new Error("model must be a provider/model reference.");
    }
    return await this.enqueueMutation(async () => {
      const card = await this.requireCard(id);
      const automation = card.metadata?.automation;
      const target = automation?.target;
      if (!automation || target?.kind !== "node-claude") {
        throw new Error("only node ticket cards have a model to change.");
      }
      if (card.status === "running" || card.metadata?.claim) {
        throw new Error("stop the card before changing its model.");
      }
      const refusal = this.checkTargetModel?.({ agentId: card.agentId, model: requested });
      if (refusal) {
        throw new Error(`model ${requested} is not allowed for this card's agent (${refusal}).`);
      }
      if (target.model === requested) {
        return card;
      }
      return await this.updateCard(
        card,
        {
          metadata: {
            ...card.metadata,
            automation: { ...automation, target: { ...target, model: requested } },
          },
        },
        { expectedUpdatedAt: card.updatedAt },
      );
    });
  }
}

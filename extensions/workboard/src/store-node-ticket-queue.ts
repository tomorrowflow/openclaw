import type { WorkboardCard, WorkboardStartRequestSource } from "@openclaw/workboard-contract";
import { formatUsageLimitReset, nodeTicketStartRequestPatch } from "./node-ticket-start-queue.js";
import { nodeTicketReopen, nodeTicketTarget } from "./node-ticket.js";
import { cardBoardId } from "./store-card-helpers.js";
import { workboardClassRung } from "./store-constants.js";
import { WorkboardWorkflowStore } from "./store-workflow.js";

const AGENT_START_WINDOW_MS = 24 * 60 * 60 * 1000;
const NODE_GONE = /\bnode (?:disconnected|not connected)\b/;

/**
 * Whether the card's last run, started at or after `since`, ended before it
 * produced a round because its node went away, as when a deploy restarts it:
 * the run failed on the node disconnecting or not being connected, and the
 * worktree holds no report or round. A run that failed on its own error, or
 * after it reported, produced its round.
 */
function nodeLeftBeforeRound(card: WorkboardCard, since = 0): boolean {
  const worktree = card.metadata?.automation?.target?.worktree;
  const attempt = card.metadata?.attempts?.at(-1);
  return (
    !card.startRequest &&
    !worktree?.handoff &&
    !worktree?.rounds?.length &&
    attempt?.status === "blocked" &&
    attempt.startedAt >= since &&
    NODE_GONE.test(attempt.error ?? "")
  );
}

export class WorkboardNodeTicketQueueStore extends WorkboardWorkflowStore {
  /**
   * Queues a node ticket's start that has to wait, with the notice that
   * says what it waits for, in one write. A queued card keeps its first
   * request so its place in line holds. Queueing a backlog card moves it to
   * todo in the same write, so moving it back to backlog stays the way to
   * cancel. A reopened ticket's request names the reopen as its source,
   * whoever asked for the start.
   */
  async requestNodeTicketStart(
    id: string,
    input: {
      source: Extract<WorkboardStartRequestSource, "operator" | "merge_wait">;
      notice: (card: WorkboardCard) => string;
    },
  ): Promise<{ card: WorkboardCard; queued: boolean }> {
    return await this.enqueueMutation(async () => {
      const now = Date.now();
      const result = await this.updateLatestCard(
        id,
        (card) =>
          card.startRequest
            ? undefined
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
   * Queues an agent's start of a node ticket's first round within its board's
   * `agentStarts` grant: the agent it names, a class at one of its rungs, and
   * at most `perDay` starts in any 24 hours. The queue starts it like the
   * operator's queued Start; `agentStart` stays on the card so the trust KPIs
   * can tell who started it. An agent start of a queued card changes nothing.
   * A start whose node went away before the round neither counts nor makes the
   * ticket one that already ran, so the agent starts it again.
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
      if (target.worktree && !nodeLeftBeforeRound(card)) {
        throw new Error(
          "This ticket already ran; its next round starts from the review decision, not a start.",
        );
      }
      const rung = workboardClassRung(orchestration, card.labels)?.rung ?? "a";
      if (!grant.rungs.includes(rung)) {
        throw new Error(
          `Board ${boardId} lets ${agentId} start classes at rung ${grant.rungs.join(" or ")}; this card's class is at rung ${rung}.`,
        );
      }
      const since = now - AGENT_START_WINDOW_MS;
      const recent = (await this.list({ boardId }))
        .flatMap((entry) => {
          const start = entry.metadata?.automation?.agentStart;
          return start?.agentId === agentId &&
            start.requestedAt > since &&
            !nodeLeftBeforeRound(entry, start.requestedAt)
            ? [start.requestedAt]
            : [];
        })
        .toSorted((a, b) => a - b);
      const oldest = recent[0];
      if (oldest !== undefined && recent.length >= grant.perDay) {
        throw new Error(
          `Board ${boardId} allows ${agentId} ${grant.perDay} starts in 24 hours, and all are used; the next one is possible after ${formatUsageLimitReset(oldest + AGENT_START_WINDOW_MS)}.`,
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

import type { WorkboardCard } from "@openclaw/workboard-contract";
import { publishedReviewRounds, withSampleReadDecision } from "./review-decisions.js";
import { WorkboardNodeTicketEscalationStore } from "./store-node-ticket-escalation.js";

export class WorkboardNodeTicketSampleStore extends WorkboardNodeTicketEscalationStore {
  /**
   * Records that the operator read the PR of a published round an agent
   * accepted into the human review sample. This read, or the PR merging or
   * closing on GitHub, takes the PR off the operator's list. The first read of
   * a round stands; a rework round publishes a new decision without one.
   */
  async readNodeTicketSample(id: string): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(id, (card) => {
        const worktree = card.metadata?.automation?.target?.worktree;
        const latest = publishedReviewRounds(card).at(-1);
        if (
          worktree?.handoff?.phase !== "published" ||
          !latest?.sampled ||
          latest.decidedBy !== "agent"
        ) {
          throw new Error(
            "only a published node ticket an agent accepted into the review sample can be marked read.",
          );
        }
        if (latest.readAt !== undefined) {
          return undefined;
        }
        return { ownedReviewDecisions: withSampleReadDecision(card, Date.now()) };
      });
      return result.card;
    });
  }
}

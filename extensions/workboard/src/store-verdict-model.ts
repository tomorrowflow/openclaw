import type { WorkboardCard, WorkboardCommentSource } from "@openclaw/workboard-contract";
import { withVerdictModel } from "./review-decisions.js";
import type { WorkboardCommentInput, WorkboardMutationScope } from "./store-inputs.js";
import { WorkboardNodeTicketSampleStore } from "./store-node-ticket-sample.js";

export class WorkboardVerdictModelStore extends WorkboardNodeTicketSampleStore {
  /**
   * Cards each running session posted a verdict on, until its turn ends and
   * names the model. In memory: a Gateway restart in between leaves those
   * verdicts without a model, which reads as not recorded.
   */
  private readonly verdictSessions = new Map<string, Set<string>>();

  /** Runs after an agent's verdict on an imported round, which can make the round ready for its decision. */
  onVerdict?: (card: WorkboardCard, verdictBy: WorkboardCommentSource) => Promise<void>;

  override async addComment(
    id: string,
    input: WorkboardCommentInput,
    scope?: WorkboardMutationScope,
    source?: WorkboardCommentSource,
    sessionKey?: string,
  ): Promise<WorkboardCard> {
    const card = await super.addComment(id, input, scope, source, sessionKey);
    const verdict = card.reviewDecisions?.at(-1);
    if (sessionKey && verdict?.kind === "verdict" && verdict.sessionKey === sessionKey) {
      this.verdictSessions.set(
        sessionKey,
        (this.verdictSessions.get(sessionKey) ?? new Set()).add(id),
      );
    }
    if (verdict?.kind === "verdict" && verdict.commentId === card.metadata?.comments?.at(-1)?.id) {
      await this.onVerdict?.(card, verdict.actor);
    }
    return card;
  }

  /**
   * Records the model that ran a session's turn on the verdicts it posted
   * meanwhile, and forgets the session either way. Accepted edge case: a
   * failed fallback attempt whose stamp lands after the next attempt posted
   * another verdict on the same card credits that verdict to its own model.
   */
  async recordVerdictModel(sessionKey: string, model: string | undefined): Promise<void> {
    const cards = this.verdictSessions.get(sessionKey);
    this.verdictSessions.delete(sessionKey);
    if (!cards || model === undefined) {
      return;
    }
    await this.enqueueMutation(async () => {
      for (const id of cards) {
        if (await this.get(id)) {
          await this.updateLatestCard(id, (card) => {
            const reviewDecisions = withVerdictModel(card, sessionKey, model);
            return reviewDecisions ? { ownedReviewDecisions: reviewDecisions } : undefined;
          });
        }
      }
    });
  }
}

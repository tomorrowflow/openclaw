import type { WorkboardAgentRung } from "./index.js";
import type {
  WorkboardNodeVisualRead,
  WorkboardVerificationVerdict,
  WorkboardVisualVerdict,
} from "./verification.js";

/** Who made a review decision: the operator, or the agent with that id. */
export type WorkboardReviewDecisionActor = "operator" | `agent:${string}`;

type ReviewDecisionBase = {
  id: string;
  /** The rework round the decision is about; 0 is the ticket's first round. */
  round: number;
  actor: WorkboardReviewDecisionActor;
  /** The actor's session, when it had one and recorded it. */
  sessionKey?: string;
  /** The card comment that carries the decision's text. */
  commentId?: string;
  /** Absent only on a row moved from a round that recorded no time for it. */
  decidedAt?: number;
};

/**
 * One decision on a node ticket's review round, a row of the store's review
 * decision table read onto the card, oldest first. A row is written when the
 * decision is made and is not rewritten by a later one, except a verdict's
 * `model`:
 *
 * - `verification` and `cross_verification`: the board's verifier finished;
 *   `decidedAt` is when. `visual` pairs its visual read with the operator's
 *   visual check, once the operator recorded one.
 * - `verdict`: an agent posted `Verdict: accept|rework` on the imported round.
 *   `model` is the `provider/model` that ran the posting session's turn,
 *   filled in when that turn ends; absent when the turn's end was never seen.
 * - `operator_decision`: the move that decided the imported round, to done
 *   (`accept`) or back to todo (`rework`). The operator makes it, or the agent
 *   named in `actor` at rung b or c, whose `rework` is its own rework verdict.
 *   The board's operator delegate decides for the operator, named in `delegate`;
 *   `commentId` is then the Workboard notice that says so. On an agent's accept,
 *   `commentId` is the note that its base merge check ran on a stale base or
 *   could not run.
 *   `published` turns true once the round's draft PR was pushed, at
 *   `publishedAt`; a decision whose publish failed stays unpublished.
 *   `sampled` is set on an agent's accept, and `readAt` is when the operator
 *   marked a sampled round's PR as read. `rung` is the rung the round ran at.
 */
export type WorkboardReviewDecision =
  | (ReviewDecisionBase & {
      kind: "verification" | "cross_verification";
      outcome: WorkboardVerificationVerdict;
      model?: string;
      startedAt?: number;
      /** The verifier could not run the proof, so it is no proof either way. */
      notRun?: true;
      /** The verification ended without a valid report, so it is no proof either way. */
      reportMissing?: true;
      visual?: { verifier: WorkboardNodeVisualRead["verdict"]; operator: WorkboardVisualVerdict };
    })
  | (ReviewDecisionBase & { kind: "verdict"; outcome: "accept" | "rework"; model?: string })
  | (ReviewDecisionBase & {
      kind: "operator_decision";
      outcome: "accept" | "rework";
      published: boolean;
      importedAt?: number;
      publishedAt?: number;
      sampled?: boolean;
      readAt?: number;
      rung?: WorkboardAgentRung;
      /** The board's operator delegate that made this operator decision; `actor` stays `operator`. */
      delegate?: `agent:${string}`;
    });

export type WorkboardReviewDecisionKind = WorkboardReviewDecision["kind"];

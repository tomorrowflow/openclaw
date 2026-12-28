import type {
  WorkboardAutoMergeWaitCause,
  WorkboardCard,
  WorkboardMergeRegression,
  WorkboardNodeHandoff,
  WorkboardNodePreview,
  WorkboardNodeVerification,
  WorkboardNodeWorktree,
  WorkboardPullRequestState,
  WorkboardReviewDecision,
  WorkboardVisualVerdict,
} from "@openclaw/workboard-contract";
import {
  visualCheckComment,
  visualCheckNote,
  type WorkboardNodeRoundFacts,
  withNodeRound,
} from "./node-ticket-rounds.js";
import { NO_FULL_SUITE_PROOF } from "./node-ticket-verification.js";
import { nodeTicketReviewComments } from "./node-ticket.js";
import {
  withoutVerificationDecisions,
  withPublishedDecision,
  withVerificationDecision,
  withVisualCheckDecision,
} from "./review-decisions.js";
import { type VerificationSlot, visualCheckVerification } from "./review-readiness.js";
import { appendComment, assertCanMutateClaimedCard, cardBoardId } from "./store-card-helpers.js";
import type { WorkboardAgentActor, WorkboardMutationScope } from "./store-inputs.js";
import { WorkboardNotificationStore } from "./store-notifications.js";
import { type WorkboardNodeHandoffInput, withNodeHandoff } from "./store-target-normalizers.js";

// The conflict comment names this many conflicting files.
const MAX_NAMED_CONFLICTS = 20;

function conflictingFilesSentence(files: readonly string[] | undefined): string {
  if (!files?.length) {
    return "";
  }
  const named = files.slice(0, MAX_NAMED_CONFLICTS).map((file) => `\`${file}\``);
  const more = files.length - named.length;
  return ` Conflicting files: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}

type PublishedHandoff = Extract<WorkboardNodeHandoff, { phase: "published" }>;
type PublishedPullRequest = NonNullable<PublishedHandoff["pullRequest"]>;

/** Writes to a node ticket's recorded worktree; a replaced worktree is left alone. */
export class WorkboardNodeWorktreeStore extends WorkboardNotificationStore {
  /** Runs once a published PR is recorded merged, by the PR state sync or by Workboard's own merge. */
  onMerged?: (card: WorkboardCard) => Promise<void>;

  /** Records the handoff phase on the card's node worktree; a replaced worktree is left alone. */
  async setNodeHandoff(
    id: string,
    input: WorkboardNodeHandoffInput,
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard | undefined> {
    return await this.updateNodeWorktree(id, input, scope, withNodeHandoff, (card) =>
      input.handoff?.phase === "published"
        ? withPublishedDecision(card, input.handoff.publishedAt)
        : undefined,
    );
  }

  /**
   * Records the GitHub state of the published handoff's PR. Writes only a
   * changed state of the same PR on the same worktree, so a sync that finds
   * nothing new leaves the card's `updatedAt` alone.
   */
  async recordPullRequestState(
    id: string,
    input: {
      worktreePath: string;
      pullRequestUrl: string;
      state: WorkboardPullRequestState;
      checkedAt: number;
      mergedAt?: number;
      mergeCommit?: string;
    },
  ): Promise<WorkboardCard | undefined> {
    const recorded = await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          const handoff = worktree?.handoff;
          if (
            !target ||
            worktree?.path !== input.worktreePath ||
            handoff?.phase !== "published" ||
            handoff.pullRequestUrl !== input.pullRequestUrl ||
            handoff.pullRequest?.state === input.state
          ) {
            return undefined;
          }
          const { worktreePath: _path, pullRequestUrl: _url, ...pullRequest } = input;
          return {
            metadata: {
              ...card.metadata,
              automation: {
                ...card.metadata?.automation,
                target: {
                  ...target,
                  worktree: { ...worktree, handoff: { ...handoff, pullRequest } },
                },
              },
            },
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.updated ? result.card : undefined;
    });
    if (recorded && input.state === "merged") {
      await this.onMerged?.(recorded);
    }
    return recorded;
  }

  /**
   * Reopens a done ticket whose open PR conflicts with its base for a rework
   * round that merges the base; the comment is that round's review feedback.
   * A card an operator moved to todo without a review comment gets the same
   * round. Once per publish: a card an operator moved with one, or a publish
   * already reopened, is left alone.
   */
  async reopenConflictingPullRequest(
    id: string,
    input: {
      worktreePath: string;
      pullRequestUrl: string;
      now: number;
      /** The conflicting files the comment names, when the caller could read them. */
      files?: string[];
    },
  ): Promise<WorkboardCard | undefined> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          const handoff = worktree?.handoff;
          const reopened =
            (card.status === "todo" || card.status === "ready") &&
            nodeTicketReviewComments(card).length === 0;
          if (
            (card.status !== "done" && !reopened) ||
            card.metadata?.archivedAt ||
            !target ||
            worktree?.path !== input.worktreePath ||
            handoff?.phase !== "published" ||
            handoff.pullRequestUrl !== input.pullRequestUrl ||
            handoff.conflictReworkAt !== undefined
          ) {
            return undefined;
          }
          // An operator's move from done reopened an accepted publish too; a
          // move from backlog or review never followed an accept.
          const fromDone =
            !reopened ||
            card.events?.findLast(
              (event) =>
                event.kind === "moved" &&
                event.fromStatus !== "todo" &&
                event.fromStatus !== "ready",
            )?.fromStatus === "done";
          return {
            ...(reopened ? {} : { status: "todo" as const }),
            metadata: {
              ...card.metadata,
              comments: appendComment(
                card.metadata?.comments,
                `The draft PR ${input.pullRequestUrl} no longer merges into its base branch.${conflictingFilesSentence(input.files)} Merge the base branch into the PR branch as a new merge commit, resolve the conflicts keeping both sides' intent, and re-run the ticket's proof on the merged result.`,
                input.now,
              ),
              automation: {
                ...card.metadata?.automation,
                target: {
                  ...target,
                  worktree: {
                    ...worktree,
                    handoff: {
                      ...handoff,
                      conflictReworkAt: input.now,
                      ...(fromDone ? { conflictReworkFromDone: true as const } : {}),
                    },
                  },
                },
              },
            },
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.updated ? result.card : undefined;
    });
  }

  /** Adds a report's decisions or an import's changes to the worktree's current round. */
  async recordNodeRound(
    id: string,
    input: WorkboardNodeRoundFacts & { worktreePath: string },
    scope?: WorkboardMutationScope,
  ): Promise<WorkboardCard | undefined> {
    return await this.updateNodeWorktree(id, input, scope, withNodeRound);
  }

  /**
   * Records the regression the watch found on a merged PR with its notice
   * comment: the first one stands, so a later sync never replaces it or
   * repeats the notice. Returns undefined when the card no longer holds that
   * merge or already has a regression.
   */
  async recordMergeRegression(
    id: string,
    input: { pullRequestUrl: string; regression: WorkboardMergeRegression; notice: string },
  ): Promise<WorkboardCard | undefined> {
    const { card, updated } = await this.updatePullRequestFacts(
      id,
      (pullRequest, handoff) =>
        handoff.pullRequestUrl === input.pullRequestUrl &&
        pullRequest.state === "merged" &&
        !pullRequest.regression
          ? { ...pullRequest, regression: input.regression }
          : undefined,
      input.notice,
    );
    return updated ? card : undefined;
  }

  /**
   * Records Workboard's own merge of the published PR with its notice: the
   * rung c auto-merge (`autoMerged`), or the operator's approval of a held PR,
   * which stays an operator merge like one made on GitHub. The merge facts are
   * the ones the PR state sync records for any merge, so the regression watch
   * starts on it at once.
   */
  async recordMerge(
    id: string,
    input: {
      pullRequestUrl: string;
      mergedAt: number;
      mergeCommit: string;
      notice: string;
      autoMerged: boolean;
    },
  ): Promise<WorkboardCard | undefined> {
    const { card, updated } = await this.updatePullRequestFacts(
      id,
      (pullRequest, handoff) => {
        if (handoff.pullRequestUrl !== input.pullRequestUrl || pullRequest.state === "merged") {
          return undefined;
        }
        const { autoMergeWait: _wait, ...rest } = pullRequest;
        return {
          ...rest,
          state: "merged",
          checkedAt: input.mergedAt,
          mergedAt: input.mergedAt,
          mergeCommit: input.mergeCommit,
          ...(input.autoMerged ? { autoMerged: true as const } : {}),
        };
      },
      input.notice,
    );
    if (!updated || !card) {
      return undefined;
    }
    await this.onMerged?.(card);
    return card;
  }

  /**
   * Records why the auto-merge passes over the PR, with its notice, only when
   * the cause changed: a held path read or a re-run at another head is a new
   * cause, and so is the operator's answer to a billing hold. No cause clears
   * it without a notice. `checksRerunHead` records a re-run apart from the
   * wait, so a later wait does not erase it.
   */
  async setAutoMergeWait(
    id: string,
    input: {
      pullRequestUrl: string;
      wait?: WorkboardAutoMergeWaitCause;
      at: number;
      notice?: string;
      checksRerunHead?: string;
    },
  ): Promise<void> {
    await this.updatePullRequestFacts(
      id,
      (pullRequest, handoff) => {
        const current = pullRequest.autoMergeWait;
        const head = (wait?: WorkboardAutoMergeWaitCause) =>
          wait && "headCommit" in wait ? wait.headCommit : undefined;
        const answer = (wait?: WorkboardAutoMergeWaitCause) =>
          wait?.reason === "checks_billing" ? wait.answer : undefined;
        const unchanged =
          current?.reason === input.wait?.reason &&
          head(current) === head(input.wait) &&
          answer(current) === answer(input.wait) &&
          (input.checksRerunHead === undefined ||
            input.checksRerunHead === pullRequest.checksRerunHead);
        if (handoff.pullRequestUrl !== input.pullRequestUrl || unchanged) {
          return undefined;
        }
        const { autoMergeWait: _wait, ...rest } = pullRequest;
        const next = input.checksRerunHead
          ? { ...rest, checksRerunHead: input.checksRerunHead }
          : rest;
        return input.wait ? { ...next, autoMergeWait: { ...input.wait, since: input.at } } : next;
      },
      input.wait ? input.notice : undefined,
    );
  }

  /**
   * The operator's call that a recorded regression was not one: the trust
   * KPIs leave it out. A demotion it caused stays; the operator promotes the
   * class again with `workboard.boards.upsert`. A repeat keeps the first time.
   */
  async dismissMergeRegression(id: string): Promise<WorkboardCard> {
    const refusal = "only a merged node ticket PR with a recorded regression can be dismissed.";
    const { card } = await this.updatePullRequestFacts(id, (pullRequest) => {
      if (!pullRequest.regression) {
        throw new Error(refusal);
      }
      return pullRequest.regression.dismissedAt === undefined
        ? { ...pullRequest, regression: { ...pullRequest.regression, dismissedAt: Date.now() } }
        : undefined;
    });
    if (!card?.metadata?.automation?.target?.worktree?.handoff) {
      throw new Error(refusal);
    }
    return card;
  }

  /**
   * Rewrites the published handoff's PR facts, with `notice` as a Workboard
   * comment; `change` returns undefined for no write.
   */
  private async updatePullRequestFacts(
    id: string,
    change: (
      pullRequest: PublishedPullRequest,
      handoff: PublishedHandoff,
    ) => PublishedPullRequest | undefined,
    notice?: string,
  ): Promise<{ card: WorkboardCard | undefined; updated: boolean }> {
    return await this.enqueueMutation(async () => {
      let published = false;
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          const handoff = worktree?.handoff;
          if (!target || !worktree || handoff?.phase !== "published" || !handoff.pullRequest) {
            return undefined;
          }
          published = true;
          const pullRequest = change(handoff.pullRequest, handoff);
          return pullRequest
            ? {
                metadata: {
                  ...card.metadata,
                  ...(notice ? { comments: appendComment(card.metadata?.comments, notice) } : {}),
                  automation: {
                    ...card.metadata?.automation,
                    target: {
                      ...target,
                      worktree: { ...worktree, handoff: { ...handoff, pullRequest } },
                    },
                  },
                },
              }
            : undefined;
        },
        { allowAutomationLaunch: true },
      );
      return { card: published ? result.card : undefined, updated: result.updated };
    });
  }

  /** Records the current round's verification in its slot, replacing the previous record. */
  async setNodeVerification(
    id: string,
    input: {
      worktreePath: string;
      slot?: VerificationSlot;
      verification: WorkboardNodeVerification;
    },
  ): Promise<WorkboardCard | undefined> {
    return await this.updateNodeWorktree(
      id,
      input,
      undefined,
      (worktree, { slot = "verification", verification }) => ({
        ...worktree,
        [slot]: verification,
      }),
      (card) =>
        input.verification.phase === "done"
          ? withVerificationDecision(card, input.slot ?? "verification", input.verification)
          : undefined,
    );
  }

  /**
   * The operator's re-run: drops a finished verification of a ticket waiting
   * in review on its imported round, and its cross-verification, so the
   * handoff pass starts both afresh. The way back from an `error` verdict.
   * `requestedBy` is the board's operator delegate asking instead, which it
   * may once per round, for a verification that could not finish or has no
   * full-suite proof.
   */
  async dropNodeVerification(
    id: string,
    requestedBy?: WorkboardAgentActor,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      if (requestedBy) {
        const board = await this.boardOrchestration(cardBoardId(await this.requireCard(id)));
        const delegate = board?.operatorDelegate;
        if (!delegate || requestedBy !== `agent:${delegate.agentId}`) {
          throw new Error(
            "Only the board's operator delegate can re-run a verification; the operator re-runs it otherwise.",
          );
        }
      }
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          if (
            !target ||
            !worktree ||
            worktree.handoff?.phase !== "imported" ||
            card.status !== "review" ||
            card.metadata?.archivedAt
          ) {
            throw new Error(
              "only a node ticket waiting in review on an imported round can be verified again.",
            );
          }
          if (
            worktree.verification?.phase !== "done" ||
            worktree.crossVerification?.phase === "running"
          ) {
            throw new Error(
              worktree.verification
                ? "the verification is still running; wait for its comment."
                : "this round has no finished verification to re-run; the handoff pass starts one when the board has a verifier.",
            );
          }
          const { verification: _dropped, crossVerification: _droppedCross, ...rest } = worktree;
          if (requestedBy) {
            const { verdict, summary } = worktree.verification;
            if (
              verdict !== "error" &&
              !summary.replace(/^[\s`*]+/, "").startsWith(NO_FULL_SUITE_PROOF)
            ) {
              throw new Error(
                "Only a verification that could not finish or has no full-suite proof can be re-run; decide the round on its verdict.",
              );
            }
            if (worktree.handoff.reverifiedBy) {
              throw new Error(
                "This round's verification was already re-run once; leave the decision to the operator.",
              );
            }
          }
          const handoff = requestedBy
            ? { ...worktree.handoff, reverifiedBy: requestedBy }
            : worktree.handoff;
          return {
            metadata: {
              ...card.metadata,
              automation: {
                ...card.metadata?.automation,
                target: { ...target, worktree: { ...rest, handoff } },
              },
            },
            ownedReviewDecisions: withoutVerificationDecisions(card),
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.card;
    });
  }

  /**
   * Recording the check reveals the verifier's visual read on card reads
   * (`redactCard`); the comment pairing the two has no agent source, so it
   * is never taken for the verifier's own comment.
   */
  async setNodeVisualCheck(
    id: string,
    input: { verdict: WorkboardVisualVerdict; note?: string },
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const verification = visualCheckVerification(card);
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          if (!verification || !target || !worktree) {
            throw new Error(
              worktree?.handoff?.phase === "imported" && !card.metadata?.archivedAt
                ? "this round's verification has not finished; record the visual check after the verifier's comment."
                : "only a node ticket waiting on an imported round can get a visual check.",
            );
          }
          if (verification.visualCheck) {
            throw new Error(
              "this verification already has a visual check; re-run the verification (workboard.cards.verify) to record a new one.",
            );
          }
          const note = visualCheckNote(input.note);
          const visualCheck = { verdict: input.verdict, ...(note ? { note } : {}), at: Date.now() };
          return {
            metadata: {
              ...card.metadata,
              comments: appendComment(
                card.metadata?.comments,
                visualCheckComment(verification.visual, visualCheck),
                visualCheck.at,
                "operator",
              ),
              automation: {
                ...card.metadata?.automation,
                target: {
                  ...target,
                  worktree: { ...worktree, verification: { ...verification, visualCheck } },
                },
              },
            },
            ownedReviewDecisions: withVisualCheckDecision(card, verification, input.verdict),
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.card;
    });
  }

  /**
   * Replaces the card's review preview record (absent `preview` clears it)
   * only while the record is still the one the caller read, `expectedAt`
   * naming it by its `at` (absent: no record). False when it changed.
   */
  async setNodePreview(
    id: string,
    input: {
      worktreePath: string;
      expectedAt: number | undefined;
      preview: WorkboardNodePreview | undefined;
    },
  ): Promise<boolean> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          if (
            !target ||
            worktree?.path !== input.worktreePath ||
            worktree.preview?.at !== input.expectedAt
          ) {
            return undefined;
          }
          const { preview: _replaced, ...rest } = worktree;
          return {
            metadata: {
              ...card.metadata,
              automation: {
                ...card.metadata?.automation,
                target: {
                  ...target,
                  worktree: input.preview ? { ...rest, preview: input.preview } : rest,
                },
              },
            },
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.updated;
    });
  }

  /**
   * The operator's Retry of a failed review preview. A record holding a port
   * goes back to `starting`, which the preview pass, finding no start of its
   * own running, tears down and starts again; one without (no port was free)
   * is dropped, so the pass allocates afresh.
   */
  async retryNodePreview(id: string): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          const target = card.metadata?.automation?.target;
          const worktree = target?.worktree;
          const preview = worktree?.preview;
          if (!target || !worktree || preview?.state !== "failed") {
            throw new Error("only a failed review preview can be retried.");
          }
          const { preview: _failed, ...rest } = worktree;
          const { error: _error, port, ...kept } = preview;
          return {
            metadata: {
              ...card.metadata,
              automation: {
                ...card.metadata?.automation,
                target: {
                  ...target,
                  worktree:
                    port === undefined
                      ? rest
                      : { ...rest, preview: { ...kept, state: "starting", port, at: Date.now() } },
                },
              },
            },
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.card;
    });
  }

  private async updateNodeWorktree<T extends { worktreePath: string; summary?: string }>(
    id: string,
    input: T,
    scope: WorkboardMutationScope | undefined,
    update: (worktree: WorkboardNodeWorktree, input: T) => WorkboardNodeWorktree,
    decisions?: (card: WorkboardCard) => WorkboardReviewDecision[] | undefined,
  ): Promise<WorkboardCard | undefined> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (card) => {
          assertCanMutateClaimedCard(card, scope);
          const target = card.metadata?.automation?.target;
          if (!target?.worktree || target.worktree.path !== input.worktreePath) {
            return undefined;
          }
          return {
            metadata: {
              ...card.metadata,
              automation: {
                ...card.metadata?.automation,
                ...(input.summary ? { summary: input.summary } : {}),
                target: { ...target, worktree: update(target.worktree, input) },
              },
            },
            ownedReviewDecisions: decisions?.(card),
          };
        },
        { allowAutomationLaunch: true },
      );
      return result.updated ? result.card : undefined;
    });
  }
}

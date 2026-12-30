import type {
  WorkboardAutomation,
  WorkboardCard,
  WorkboardComment,
  WorkboardNodeHandoff,
  WorkboardNodeVerification,
  WorkboardNodeWorktree,
} from "@openclaw/workboard-contract";

// Not in node-ticket.ts: card-stage.ts reads this, and importing node-ticket.ts
// would pull it into the store's import cycle.

// Agents write comments in Markdown, so the label and the value may be
// emphasized: `**Verdict:** accept`, `__Verdict: rework__: why`,
// `Verdict: **accept**`. `_` is a word character, so `\b` cannot end the value.
const REVIEW_VERDICT_PATTERN =
  /^(\*{1,2}|_{1,2})?Verdict\1?:\1?\s*(?:\*{1,2}|_{1,2})?(accept|rework)(?![a-z0-9])/i;

/** An agent's shadow verdict on a review round (`Verdict: accept|rework`), if the comment is one. */
export function reviewVerdictOf(comment: WorkboardComment): "accept" | "rework" | undefined {
  const match = comment.source?.startsWith("agent:")
    ? REVIEW_VERDICT_PATTERN.exec(comment.body.trim())?.[2]?.toLowerCase()
    : undefined;
  return match === "accept" || match === "rework" ? match : undefined;
}

/**
 * The card's automation with `sessionKey` recorded as the session of a verdict
 * posted on the imported round waiting in review; undefined when no round
 * waits. A later verdict replaces it, as the newest verdict is the round's.
 */
export function withVerdictSession(
  card: WorkboardCard,
  sessionKey: string,
): WorkboardAutomation | undefined {
  const target = card.metadata?.automation?.target;
  const worktree = target?.worktree;
  const handoff = worktree?.handoff;
  if (!target || !worktree || handoff?.phase !== "imported" || card.status !== "review") {
    return undefined;
  }
  return {
    ...card.metadata?.automation,
    target: {
      ...target,
      worktree: { ...worktree, handoff: { ...handoff, verdictSessionKey: sessionKey } },
    },
  };
}

/**
 * Why a move of an imported, unpublished round to todo or ready can't decide
 * rework: only the operator decides it from review, and a blocked card's move
 * retries the decision it left review with, so Unblock after a failed accept
 * retries the accept.
 */
export function importedReworkRefusal(
  existing: WorkboardCard,
  next: WorkboardCard,
  byAgent: boolean,
): string | undefined {
  const decided =
    existing.status === "blocked"
      ? existing.events?.findLast((event) => event.fromStatus === "review")?.toStatus
      : next.status;
  if (decided === "done") {
    return "This round was accepted; move the card to done again to retry its draft PR, then to todo with a comment to rework it.";
  }
  // A probe is archived when its round ends, never published.
  const probe = next.metadata?.automation?.probe !== undefined;
  return byAgent || probe || (decided !== "todo" && decided !== "ready")
    ? "This ticket's latest round was imported but isn't published yet. Move the card to done to push it to the draft PR, then move it to todo for rework."
    : undefined;
}

/** A Workboard block reason, which a block writes together with its failed notification. */
export function isBlockReason(card: WorkboardCard, comment: WorkboardComment): boolean {
  return (
    comment.source === undefined &&
    (card.metadata?.notifications ?? []).some(
      (notification) =>
        notification.kind === "failed" && notification.createdAt === comment.createdAt,
    )
  );
}

/** When the first verdict comment between `from` and `to` arrived, other than one by `excludedSource`. */
export function firstVerdictAt(
  card: WorkboardCard,
  from: number,
  to = Number.POSITIVE_INFINITY,
  excludedSource?: WorkboardComment["source"],
): number | undefined {
  return card.metadata?.comments?.find(
    (comment) =>
      comment.createdAt >= from &&
      comment.createdAt <= to &&
      (excludedSource === undefined || comment.source !== excludedSource) &&
      reviewVerdictOf(comment) !== undefined,
  )?.createdAt;
}

export type ImportedHandoff = Extract<WorkboardNodeHandoff, { phase: "imported" }>;

/** Where a verifier's record lives: the board's `verifier` or its `crossVerifier`. */
export type VerificationSlot = "verification" | "crossVerification";

/**
 * The verification of the imported round the card waits on. A record of
 * another head or round is stale: it is ignored and the next import replaces it.
 */
export function currentNodeVerification(
  worktree: WorkboardNodeWorktree,
  handoff: ImportedHandoff,
  slot: VerificationSlot = "verification",
): WorkboardNodeVerification | undefined {
  const verification = worktree[slot];
  return verification &&
    verification.headCommit === handoff.headCommit &&
    verification.round === (worktree.rework?.round ?? 0)
    ? verification
    : undefined;
}

/**
 * Whether a rework round's imported head is the PR head it started from while
 * that head conflicted with its base (`rework.baseConflict`): the round added
 * no commit, so its PR still conflicts. Recorded facts only; a head that merged
 * an older base and conflicts again is not seen here.
 */
export function unchangedConflictingHead(
  worktree: WorkboardNodeWorktree,
  headCommit: string,
): boolean {
  return worktree.rework?.baseConflict === true && worktree.rework.startCommit === headCommit;
}

/** Whether the imported round's verification or cross-verification finished without running. */
export function verificationNotRun(
  worktree: WorkboardNodeWorktree,
  handoff: ImportedHandoff,
): boolean {
  return (["verification", "crossVerification"] as const).some((slot) => {
    const record = currentNodeVerification(worktree, handoff, slot);
    return record?.phase === "done" && record.notRun === true;
  });
}

/** The operator reads the card's verdict and verification before deciding its rounds. */
export function operatorDecidesSighted(card: WorkboardCard): boolean {
  return card.kind === "spec";
}

/**
 * The imported round that waits for the operator's decision, whose review
 * stays blind on operator reads. Undefined once the operator decided it by
 * moving the card to done (a failed publish blocks the card in phase
 * `imported`), for a probe, which nobody decides, and for a card the
 * operator decides sighted.
 */
export function undecidedImportedRound(
  card: WorkboardCard,
): { worktree: WorkboardNodeWorktree; handoff: ImportedHandoff; round: number } | undefined {
  const worktree = card.metadata?.automation?.target?.worktree;
  const handoff = worktree?.handoff;
  if (
    !worktree ||
    handoff?.phase !== "imported" ||
    card.metadata?.automation?.probe ||
    operatorDecidesSighted(card)
  ) {
    return undefined;
  }
  const decided =
    card.status === "done" ||
    card.events?.some((event) => event.toStatus === "done" && event.at >= handoff.importedAt);
  return decided ? undefined : { worktree, handoff, round: worktree.rework?.round ?? 0 };
}

export function visualCheckVerification(
  card: WorkboardCard,
): Extract<WorkboardNodeVerification, { phase: "done" }> | undefined {
  const worktree = card.metadata?.automation?.target?.worktree;
  const handoff = worktree?.handoff;
  if (!worktree || handoff?.phase !== "imported" || card.metadata?.archivedAt) {
    return undefined;
  }
  const verification = currentNodeVerification(worktree, handoff);
  return verification?.phase === "done" ? verification : undefined;
}

/**
 * How long an imported round waits for its verification and verdict before
 * the operator may decide without them. The slowest observed pair took ~12 min.
 */
export const REVIEW_READINESS_DEADLINE_MS = 30 * 60_000;

/**
 * `since` is when the round entered the state: the import while it verifies,
 * the verification's end while the verdict is outstanding, and once ready the
 * later of the two, so the operator's wait starts at zero.
 */
export type NodeReviewReadiness =
  | { kind: "verifying"; since: number; held: boolean }
  | { kind: "reviewing"; since: number }
  | { kind: "ready"; since: number }
  | { kind: "incomplete"; since: number; missing: ReadonlyArray<"verification" | "verdict"> };

/**
 * When the imported round's verifications finished (its import when it waits
 * on none), or undefined while one it waits on is outstanding: the verification when the board had a verifier at
 * import, then the cross-verification of a rung c round, which runs only
 * after the verification passed.
 */
function nodeVerifiedAt(
  worktree: WorkboardNodeWorktree,
  handoff: ImportedHandoff,
): number | undefined {
  if (handoff.verify !== true) {
    return handoff.importedAt;
  }
  const verification = currentNodeVerification(worktree, handoff);
  if (verification?.phase !== "done") {
    return undefined;
  }
  if (handoff.crossVerify !== true || verification.verdict !== "pass") {
    return verification.endedAt;
  }
  const cross = currentNodeVerification(worktree, handoff, "crossVerification");
  return cross?.phase === "done" ? cross.endedAt : undefined;
}

/** Whether the verification the round waits on next has not started yet. */
function nodeVerificationUnstarted(
  worktree: WorkboardNodeWorktree,
  handoff: ImportedHandoff,
): boolean {
  const verification = currentNodeVerification(worktree, handoff);
  if (!verification) {
    return true;
  }
  return (
    handoff.crossVerify === true &&
    verification.phase === "done" &&
    verification.verdict === "pass" &&
    !currentNodeVerification(worktree, handoff, "crossVerification")
  );
}

/**
 * Whether an imported round has what its decision needs: its verifications
 * (see `nodeVerifiedAt`) and the board automation's verdict comment. Past the
 * deadline a round still missing either is `incomplete`, and the operator may
 * decide it anyway. The deadline runs from the import or, when later, the
 * start of the round's first verification, which the deploy's start hold
 * can defer. While `startHeld` keeps the verification the round waits on from
 * starting, the round stays `verifying` with `held`. Reads comments only for
 * whether a verdict exists. A verdict by `excludedSource`, the operator
 * delegate deciding the round, does not count: the delegate cannot clear its
 * own wait.
 */
export function nodeReviewReadiness(
  card: WorkboardCard,
  worktree: WorkboardNodeWorktree,
  handoff: ImportedHandoff,
  now: number,
  options: { startHeld?: boolean; excludedSource?: WorkboardComment["source"] } = {},
): NodeReviewReadiness {
  const verifiedAt = nodeVerifiedAt(worktree, handoff);
  const noVerification = verifiedAt === undefined;
  const verdictAt = firstVerdictAt(card, handoff.importedAt, undefined, options.excludedSource);
  const noVerdict = verdictAt === undefined;
  if (!noVerification && !noVerdict) {
    return { kind: "ready", since: Math.max(verifiedAt, verdictAt) };
  }
  const held =
    options.startHeld === true && noVerification && nodeVerificationUnstarted(worktree, handoff);
  const clockStart = Math.max(
    handoff.importedAt,
    currentNodeVerification(worktree, handoff)?.startedAt ?? handoff.importedAt,
  );
  if (!held && now - clockStart >= REVIEW_READINESS_DEADLINE_MS) {
    return {
      kind: "incomplete",
      since: handoff.importedAt,
      missing: [
        ...(noVerification ? ["verification" as const] : []),
        ...(noVerdict ? ["verdict" as const] : []),
      ],
    };
  }
  return noVerification
    ? { kind: "verifying", since: handoff.importedAt, held }
    : { kind: "reviewing", since: verifiedAt ?? handoff.importedAt };
}

import { randomUUID } from "node:crypto";
import { workboardAgentDecides } from "@openclaw/workboard-contract";
import type {
  WorkboardCard,
  WorkboardNodeWorktree,
  WorkboardOrchestrationSettings,
} from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { PluginCommandRunResult } from "openclaw/plugin-sdk/run-command";
import {
  cardInSample,
  COMMIT_ID,
  hostGit,
  nodeTicketBaseRef,
  nodeTicketTarget,
  requireHostGit,
} from "./node-ticket.js";
import { withMoveDecision } from "./review-decisions.js";
import {
  currentNodeVerification,
  type ImportedHandoff,
  importedReworkRefusal,
  nodeReviewReadiness,
  verificationNotRun,
  reviewVerdictOf,
  type VerificationSlot,
  unchangedConflictingHead,
} from "./review-readiness.js";
import {
  MAX_CARD_COMMENTS,
  workboardClassRung,
  workboardOperatorDecides,
  workboardTaskClass,
} from "./store-constants.js";
import type { WorkboardAgentActor } from "./store-inputs.js";

// Not in node-ticket.ts: who decides an imported round is a concern of its own.

// One in this many agent-accepted PRs is read by a person when the class sets no sampleEvery.
const DEFAULT_SAMPLE_EVERY = 3;

/**
 * Who accepts an imported node ticket on its move to done. The operator does
 * unless an agent moves it; an agent may only for a class at rung b or c on
 * the board whose round also ran at b or c, after posting its verdict, and, on
 * a board with a verifier, once the round's verification passed, plus its
 * cross-verification when the import picked the round for one. An accept
 * verdict then picks whether a person reads the PR: every reworked ticket,
 * and 1 in `sampleEvery` others, chosen by the card id so the sample is not
 * the reader's choice. Throws the refusal an agent gets.
 */
export function nodeTicketAcceptance(params: {
  card: WorkboardCard;
  worktree: WorkboardNodeWorktree;
  handoff: ImportedHandoff;
  actor?: WorkboardAgentActor;
  board?: Pick<WorkboardOrchestrationSettings, "classRungs" | "verifier" | "crossVerifier">;
}): ImportedHandoff {
  const { card, worktree, actor, board } = params;
  const {
    decidedBy: _decidedBy,
    sampled: _sampled,
    delegatedTo: _delegatedTo,
    ...imported
  } = params.handoff;
  if (!actor) {
    return imported;
  }
  const classRung = workboardClassRung(board, card.labels);
  const askForVerdict = "Post `Verdict: accept` or `Verdict: rework: <finding>` as a comment";
  if (!workboardAgentDecides(classRung?.rung)) {
    throw new Error(
      `Rung a: the operator accepts ${workboardTaskClass(card.labels) ?? "unclassified"} tickets. ${askForVerdict} instead of moving the card to done.`,
    );
  }
  if (!workboardAgentDecides(worktree.rung)) {
    throw new Error(
      `This round ran before its class reached rung b, so the operator accepts it. ${askForVerdict} instead of moving the card to done.`,
    );
  }
  const verdict = (card.metadata?.comments ?? [])
    .filter((comment) => comment.createdAt >= imported.importedAt)
    .flatMap((comment) => reviewVerdictOf(comment) ?? [])
    .at(-1);
  if (!verdict) {
    throw new Error(`${askForVerdict} first, then move the card to done.`);
  }
  if (verdict === "rework") {
    return { ...imported, decidedBy: actor };
  }
  if (board?.verifier) {
    requirePassedVerification(worktree, imported, "verification");
  }
  // The import stamps crossVerify (rung c, in the cross-verifier's sample, no probe);
  // a cross-verifier removed since then gates nothing.
  if (board?.crossVerifier && imported.crossVerify) {
    requirePassedVerification(worktree, imported, "crossVerification");
  }
  const sampled =
    (worktree.rework?.round ?? 0) > 0 ||
    cardInSample(card.id, classRung.sampleEvery ?? DEFAULT_SAMPLE_EVERY);
  return { ...imported, decidedBy: actor, sampled };
}

function requirePassedVerification(
  worktree: WorkboardNodeWorktree,
  imported: ImportedHandoff,
  slot: VerificationSlot,
): void {
  const verification = currentNodeVerification(worktree, imported, slot);
  const name = slot === "crossVerification" ? "cross-verification" : "verification";
  if (verification?.phase !== "done") {
    throw new Error(`The ${name} is still running; wait for its comment.`);
  }
  if (verification.verdict === "fail") {
    throw new Error(
      `The ${name} failed: ${verification.summary || "see its comment"}. Post \`Verdict: rework: …\` and rework it.`,
    );
  }
  if (verification.notRun) {
    throw new Error(
      `The ${name} did not run (${verification.summary}). Leave the card in review; the operator re-runs it.`,
    );
  }
  if (verification.verdict === "error") {
    throw new Error(
      `The ${name} could not finish (${verification.summary || "no reason recorded"}). Leave the card in review; the operator decides or re-runs it.`,
    );
  }
}

const MAX_NAMED_FLOW_REPORTS = 3;
const MAX_NAMED_CONFLICT_FILES = 10;
// An agent's tool call waits on the base check.
const BASE_CHECK_TIMEOUT_MS = 30_000;

function namedFlowReports(files: string[]): string {
  const more = files.length - MAX_NAMED_FLOW_REPORTS;
  return `${files.slice(0, MAX_NAMED_FLOW_REPORTS).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * How an accepted head merges into its base branch, checked on the Gateway
 * host at the accept. `ref` is the ref the check merged into: the freshly
 * fetched base branch, or the last fetched one.
 */
type BaseMerge =
  | { kind: "merges"; base: string; ref: string; staleBecause?: string }
  | { kind: "conflicts"; base: string; ref: string; files: string[]; staleBecause?: string }
  | { kind: "unchecked"; base: string; reason: string };

function gitFailure(result: PluginCommandRunResult): string {
  return (result.stderr || result.stdout).trim().split("\n")[0] || `exit ${result.code}`;
}

/**
 * Merges the head into the tip of its base branch with `git merge-tree`,
 * after fetching that branch into a private ref. The fetch writes no
 * FETCH_HEAD and no remote-tracking ref (`--refmap=`), so a concurrent
 * `git fetch origin` in the same clone cannot lose a ref lock to it. When the
 * fetch fails, the last fetched remote-tracking ref stands in. A base ref that
 * names no `origin/` branch, such as a pinned commit or a local branch, is
 * used as is, unfetched.
 */
async function baseMerge(
  hostRepoPath: string,
  baseRef: string,
  headCommit: string,
): Promise<BaseMerge> {
  const git = (args: string[]) => hostGit(hostRepoPath, args, undefined, BASE_CHECK_TIMEOUT_MS);
  const base =
    baseRef === "origin/HEAD"
      ? (
          await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
        ).stdout.trim() || baseRef
      : baseRef;
  const branch =
    base.startsWith("origin/") && base !== "origin/HEAD" ? base.slice("origin/".length) : undefined;
  let mergeRef = base;
  let staleBecause: string | undefined;
  if (branch) {
    const privateRef = `refs/workboard/base/${branch}`;
    const fetched = await git([
      "fetch",
      "--no-write-fetch-head",
      "--quiet",
      "--refmap=",
      "origin",
      `+refs/heads/${branch}:${privateRef}`,
    ]);
    if (fetched.code === 0) {
      mergeRef = privateRef;
    } else {
      staleBecause = gitFailure(fetched);
    }
  }
  const merge = await git([
    "-c",
    "core.quotePath=false",
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    mergeRef,
    headCommit,
  ]);
  // merge-tree exits 1 for a conflict and for a ref it cannot read; only a conflict prints the tree.
  const [tree = "", ...files] = merge.stdout.split("\n").filter(Boolean);
  const stale = staleBecause ? { staleBecause } : {};
  if (merge.code === 0) {
    return { kind: "merges", base, ref: mergeRef, ...stale };
  }
  if (merge.code === 1 && COMMIT_ID.test(tree)) {
    return { kind: "conflicts", base, ref: mergeRef, files: [...new Set(files)], ...stale };
  }
  return { kind: "unchecked", base, reason: gitFailure(merge) };
}

/** An imported round's base merge, checked for the head it names before the move's queued write. */
export type ImportedAcceptBaseCheck = { headCommit: string; merge: BaseMerge };

/**
 * Checks an imported round's head against its base branch for an agent's move
 * to done. It runs before the store's write queue, which serves every board,
 * so the fetch holds up only the agent that moves.
 */
export async function importedAcceptBaseCheck(
  card: WorkboardCard,
): Promise<ImportedAcceptBaseCheck | undefined> {
  const target = nodeTicketTarget(card);
  const handoff = target?.worktree?.handoff;
  if (!target || handoff?.phase !== "imported" || card.status === "done") {
    return undefined;
  }
  return {
    headCommit: handoff.headCommit,
    merge: await baseMerge(target.hostRepoPath, nodeTicketBaseRef(target), handoff.headCommit),
  };
}

/** The operator's own accept of an earlier round, and the head that round imported. */
type AcceptedRound = { round: number; head: string };

/**
 * The operator's own newest decision on an earlier round, when it accepted
 * that round and the PR state sync opened every round since for a base
 * conflict. Any other reopen or rework leaves the flow reports to the operator.
 */
function operatorAcceptedRound(
  card: WorkboardCard,
  worktree: WorkboardNodeWorktree,
): AcceptedRound | undefined {
  const current = worktree.rework?.round ?? 0;
  const decision = card.reviewDecisions?.findLast(
    (row) =>
      row.kind === "operator_decision" &&
      row.actor === "operator" &&
      row.delegate === undefined &&
      row.round < current,
  );
  if (decision?.kind !== "operator_decision" || decision.outcome !== "accept") {
    return undefined;
  }
  const conflictRounds = new Set(worktree.rework?.conflictRounds);
  for (let round = decision.round + 1; round <= current; round += 1) {
    if (!conflictRounds.has(round)) {
      return undefined;
    }
  }
  const head = worktree.rounds?.findLast((entry) => entry.round === decision.round)?.changes?.to;
  return head && COMMIT_ID.test(head) ? { round: decision.round, head } : undefined;
}

/**
 * The `docs/flows/` files the ticket's pull request adds, changes, or removes:
 * everything on its branch since it left the default branch, so a flow report
 * from an earlier round still counts after a rework round that left it alone.
 * Read from the host clone, which needs no recorded round, against `baseRef`,
 * the base branch the accept's merge check fetched. When that fetch failed,
 * the list can be wrong either way: a branch that merged a default branch
 * newer than the host clone's also lists that merge's flow reports, and one
 * that kept its own side of a flow report the newer base changed leaves it
 * out. With `accepted`, a report that the pull request also changed at the
 * accepted head, whose bytes match that head, and that the base branch left
 * alone between the two heads' merge bases, is left out of `pending`. Without
 * a fresh `baseRef`, a report only carries when no commit since the accepted
 * head touches `docs/flows/`.
 */
async function pullRequestFlowReports(
  hostRepoPath: string,
  baseRef: string,
  baseFetched: boolean,
  worktree: WorkboardNodeWorktree,
  headCommit: string,
  accepted: AcceptedRound | undefined,
): Promise<{ pending: string[]; carried: string[] }> {
  if (!COMMIT_ID.test(headCommit)) {
    throw new Error(`the imported head ${headCommit} is not a commit id`);
  }
  const flowsGit = async (args: string[]) =>
    new Set(
      (await requireHostGit(hostRepoPath, [...args, "--", "docs/flows"]))
        .split("\n")
        .filter(Boolean),
    );
  const flowsChanged = (from: string, to: string) =>
    flowsGit(["diff", "--name-only", "--no-renames", "--end-of-options", from, to]);
  const pullRequestFlows = async (head: string) => {
    const leftMain = await hostGit(hostRepoPath, ["merge-base", "--end-of-options", baseRef, head]);
    const mergeBase = leftMain.stdout.trim();
    // Without a default-branch ref the whole ticket is checked, from the commit its branch started at.
    const from = leftMain.code === 0 && COMMIT_ID.test(mergeBase) ? mergeBase : worktree.baseCommit;
    return { mergeBase: from, files: await flowsChanged(from, head) };
  };
  const current = await pullRequestFlows(headCommit);
  const reports = [...current.files];
  if (!accepted || reports.length === 0) {
    return { pending: reports, carried: [] };
  }
  if (
    !baseFetched &&
    (
      await flowsGit([
        "log",
        "--full-history",
        "--format=",
        "--name-only",
        `${accepted.head}..${headCommit}`,
      ])
    ).size > 0
  ) {
    return { pending: reports, carried: [] };
  }
  const [changed, acceptedReports] = await Promise.all([
    flowsChanged(accepted.head, headCommit),
    pullRequestFlows(accepted.head),
  ]);
  const baseChanged = await flowsChanged(acceptedReports.mergeBase, current.mergeBase);
  const isCarried = (file: string) =>
    !changed.has(file) && acceptedReports.files.has(file) && !baseChanged.has(file);
  return {
    pending: reports.filter((file) => !isCarried(file)),
    carried: reports.filter(isCarried),
  };
}

/**
 * An imported round's move. The move to done records who accepted it; the
 * board's rung for an agent's move is read in the queued write, so a demotion
 * applies to the next move. The operator's move to done waits for the
 * round's verification and verdict (see `nodeReviewReadiness`), as does its
 * move to todo or ready (rework), which the handoff publishes first because
 * the rework session starts from the PR branch, unless the deploy's start
 * hold defers the round's verifier. Agents rework via done. An
 * agent's accept of a pull request that changes a flow report is refused: the
 * operator decides those at every rung. The board's operator delegate moves a
 * round the operator decides as the operator, and the decision says so in a
 * notice. A deciding move records its review decision.
 */
export async function withImportedNodeTicketMove(params: {
  existing: WorkboardCard;
  next: WorkboardCard;
  actor?: WorkboardAgentActor;
  baseCheck?: ImportedAcceptBaseCheck;
  now: number;
  startHeld: () => Promise<boolean>;
  board: () => Promise<
    | Pick<
        WorkboardOrchestrationSettings,
        "classRungs" | "verifier" | "crossVerifier" | "operatorDelegate"
      >
    | undefined
  >;
}): Promise<WorkboardCard> {
  const { existing, next } = params;
  const target = nodeTicketTarget(next);
  const worktree = target?.worktree;
  if (
    !target ||
    worktree?.handoff?.phase !== "imported" ||
    existing.status === "done" ||
    next.metadata?.archivedAt
  ) {
    return next;
  }
  const rework = next.status === "todo" || next.status === "ready";
  if (!rework && next.status !== "done") {
    return next;
  }
  const board = params.actor ? await params.board() : undefined;
  const delegate = board?.operatorDelegate;
  const delegatedTo =
    delegate &&
    params.actor === `agent:${delegate.agentId}` &&
    workboardOperatorDecides(board, next.labels, worktree.rung)
      ? params.actor
      : undefined;
  const actor = delegatedTo ? undefined : params.actor;
  const refusal = rework ? importedReworkRefusal(existing, next, actor !== undefined) : undefined;
  if (refusal) {
    throw new Error(refusal);
  }
  // An agent's move passes nodeTicketAcceptance, which already demands both.
  // A probe is never reviewed, so it has no verdict to wait for.
  const readiness =
    actor || next.metadata?.automation?.probe
      ? undefined
      : nodeReviewReadiness(next, worktree, worktree.handoff, params.now, {
          startHeld: await params.startHeld(),
          excludedSource: delegatedTo,
        });
  // The operator's rework of a round whose verifier the hold defers needs no verification.
  if (readiness?.kind === "verifying" && readiness.held && (!rework || delegatedTo)) {
    throw new Error(
      "This round's verifier waits for the deploy's start hold to end; decide once its comment arrives.",
    );
  }
  if (readiness?.kind === "verifying" && !readiness.held) {
    throw new Error(
      "This round's verification is still running; wait for its comment before deciding.",
    );
  }
  if (readiness?.kind === "reviewing") {
    throw new Error(
      "The board automation hasn't posted its verdict on this round yet; wait for its comment before deciding.",
    );
  }
  // Accepting a round nothing verified would merge it unchecked; reworking it needs no verification.
  if (readiness && !rework && verificationNotRun(worktree, worktree.handoff)) {
    throw new Error(
      "This round's verification did not run: no verifier model could do its work. Re-run it with workboard.cards.verify once a verifier model is available, then decide.",
    );
  }
  const accepted = nodeTicketAcceptance({
    card: next,
    worktree,
    handoff: worktree.handoff,
    actor,
    board,
  });
  const handoff = delegatedTo ? { ...accepted, delegatedTo } : accepted;
  let baseNote: string | undefined;
  let flowNote: string | undefined;
  // `sampled` marks an agent's accept; its rework verdict moves on to publish the draft PR.
  // A delegated accept is not the operator's own either.
  if ((actor && handoff.sampled !== undefined) || (delegatedTo && !rework)) {
    if (unchangedConflictingHead(worktree, handoff.headCommit)) {
      throw new Error(
        "This round added no commit to its PR head, which conflicts with its base branch. Post `Verdict: rework: merge the base branch` and rework it, or leave the card in review for the operator.",
      );
    }
    // Only a re-import between the check and this write changes the head, and its new round has no verdict yet.
    if (params.baseCheck?.headCommit !== handoff.headCommit) {
      throw new Error(
        "The Gateway has not checked this round's head against its base branch. Move the card to done again with workboard_move.",
      );
    }
    const { merge } = params.baseCheck;
    const stale =
      merge.kind !== "unchecked" && merge.staleBecause
        ? `The Gateway could not fetch ${merge.base} (${merge.staleBecause}), so it checked the last fetched ${merge.base}.`
        : undefined;
    if (merge.kind === "conflicts") {
      const named = merge.files.slice(0, MAX_NAMED_CONFLICT_FILES).join(", ");
      const more = merge.files.length - MAX_NAMED_CONFLICT_FILES;
      throw new Error(
        [
          `This round's head conflicts with ${merge.base} in ${named}${more > 0 ? ` and ${more} more` : ""}. Post \`Verdict: rework: merge the base branch\` and rework it, or leave the card in review for the operator.`,
          ...(stale ? [stale] : []),
        ].join(" "),
      );
    }
    baseNote =
      merge.kind === "unchecked"
        ? `Accepted without a merge check: the Gateway could not merge this round's head into ${merge.base} (${merge.reason}).`
        : stale;
    const acceptedRound = operatorAcceptedRound(next, worktree);
    const flowReports = await pullRequestFlowReports(
      target.hostRepoPath,
      merge.kind === "unchecked" ? nodeTicketBaseRef(target) : merge.ref,
      merge.kind !== "unchecked" && merge.staleBecause === undefined,
      worktree,
      handoff.headCommit,
      acceptedRound,
    ).catch((error: unknown) => {
      throw new Error(
        `Could not check this pull request for flow reports (${formatErrorMessage(error)}), so the operator decides it. Leave the card in review.`,
        { cause: error },
      );
    });
    if (flowReports.pending.length > 0) {
      throw new Error(
        `This pull request changes a flow report (${namedFlowReports(flowReports.pending)}), so the operator decides it. Leave the card in review.`,
      );
    }
    if (acceptedRound && flowReports.carried.length > 0) {
      flowNote = `The flow reports (${namedFlowReports(flowReports.carried)}) are unchanged since the operator accepted round ${acceptedRound.round} at ${acceptedRound.head.slice(0, 12)}.`;
    }
  }
  const notes = [baseNote, flowNote].filter((entry) => entry !== undefined);
  // The decision row names the note, which keeps it out of the next round's review feedback.
  const note =
    notes.length > 0 && !delegatedTo ? { id: randomUUID(), body: notes.join(" ") } : undefined;
  const decided = {
    ...next,
    metadata: {
      ...next.metadata,
      ...(note
        ? {
            comments: [
              ...(next.metadata?.comments ?? []),
              { ...note, createdAt: params.now },
            ].slice(-MAX_CARD_COMMENTS),
          }
        : {}),
      automation: {
        ...next.metadata?.automation,
        target: { ...target, worktree: { ...worktree, handoff } },
      },
    },
  };
  // A write that leaves the status alone decides nothing, as on a card that waits for its publish.
  if (next.status === existing.status) {
    return decided;
  }
  if (!delegatedTo) {
    return { ...decided, reviewDecisions: withMoveDecision(decided, params.now, note?.id) };
  }
  const notice = {
    id: randomUUID(),
    body: [
      `${rework ? "Sent back for rework" : "Accepted"} by ${delegatedTo.slice("agent:".length)} for the operator (board delegation).`,
      ...notes,
    ].join(" "),
    createdAt: params.now,
  };
  const withNotice = {
    ...decided,
    metadata: {
      ...decided.metadata,
      comments: [...(decided.metadata.comments ?? []), notice].slice(-MAX_CARD_COMMENTS),
    },
  };
  return { ...withNotice, reviewDecisions: withMoveDecision(withNotice, params.now, notice.id) };
}

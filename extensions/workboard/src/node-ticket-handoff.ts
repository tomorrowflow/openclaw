import path from "node:path";
import type {
  WorkboardCard,
  WorkboardNodeWorktree,
  WorkboardVerifierSettings,
} from "@openclaw/workboard-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { WorkboardLifecycleSessionReader } from "./lifecycle-sessions.js";
import { withNodeBundle } from "./node-ticket-bundle.js";
import {
  grillBranchRef,
  nodeGrillSessionToOpen,
  openNodeGrillSession,
  readNodeGrillResult,
} from "./node-ticket-grill-session.js";
import { createPullRequestStateSync } from "./node-ticket-pr-state.js";
import { createNodePreviews } from "./node-ticket-preview.js";
import { type NodeProbeEnd, nodeProbeEnd, nodeProbeNotice } from "./node-ticket-probe.js";
import {
  publishCandidate,
  publishNodeTicket,
  type WorkboardGitHubAccess,
} from "./node-ticket-publish.js";
import { drainStartQueue, POOL_SLOT, reopenNodeTicket, slotKey } from "./node-ticket-reopen.js";
import type { WorkboardNodeTicketStart } from "./node-ticket-reopen.js";
import { parseNumstat } from "./node-ticket-rounds.js";
import {
  crossVerifies,
  nodeVerificationStep,
  runNodeVerification,
} from "./node-ticket-verification.js";
import {
  COMMIT_ID,
  HandoffSupersededError,
  hostGit,
  moveEndedNodeRoundToReview,
  nodeTicketBaseRef,
  nodeTicketReopen,
  nodeTicketTarget,
  requireHostGit,
  runNodeCommand,
  type WorkboardNodeTicketRuntime,
} from "./node-ticket.js";
import { cardBoardId } from "./store-card-helpers.js";
import {
  MAX_BLOCK_REASON_CHARS,
  MAX_PROOF_NOTE_CHARS,
  type WorkboardSlotFull,
} from "./store-constants.js";
import { capText } from "./store-normalizers.js";
import type { WorkboardStore } from "./store.js";

const MAX_IMPORT_CHECK_FENCE = 16;

type HandoffCard = {
  card: WorkboardCard;
  nodeId: string;
  repoPath: string;
  hostRepoPath: string;
  worktree: WorkboardNodeWorktree & { handoff: NonNullable<WorkboardNodeWorktree["handoff"]> };
  bundlePath: string;
};

function handoffCard(card: WorkboardCard): HandoffCard | undefined {
  const target = nodeTicketTarget(card);
  const worktree = target?.worktree;
  // A rework start (D54) or an answered ticket's start claims the card, so it
  // is running, before it swaps out the published, questions, or grilling
  // worktree record. None is an import to resume; cleaning up after one
  // would delete the worktree the start is about to reuse. A re-run of a card
  // whose import failed claims it after the done report, so that pending
  // record is the failed one, not this start's.
  const claim = card.metadata?.claim;
  if (
    !target ||
    !worktree?.handoff ||
    worktree.handoff.phase === "published" ||
    worktree.handoff.phase === "questions" ||
    worktree.handoff.phase === "grilling" ||
    (worktree.handoff.phase === "pending" &&
      claim &&
      claim.claimedAt > worktree.handoff.reportedAt) ||
    card.status !== "running" ||
    card.metadata?.archivedAt
  ) {
    return undefined;
  }
  return {
    card,
    nodeId: target.nodeId,
    repoPath: target.repoPath,
    hostRepoPath: target.hostRepoPath,
    worktree: { ...worktree, handoff: worktree.handoff },
    bundlePath: path.posix.join(target.worktreesRoot, `wb-${card.id}.bundle`),
  };
}

/**
 * Where a round's recorded changes start. A round that merged main would
 * otherwise list all of main's changes since `from`, which buries the round's
 * own work. Diffing from git's automatic merge of `from` with the newest
 * merged-in parent leaves the round's own commits and conflict resolutions;
 * an unresolved conflict there holds markers, so a resolved file shows its
 * resolution. The merge tree is unreachable, so `git gc` may prune it after
 * its grace period; a round that old reads no diffs (accepted edge case).
 */
export async function roundReviewFrom(
  repoPath: string,
  from: string,
  head: string,
): Promise<string> {
  const merges = await hostGit(repoPath, [
    "rev-list",
    "--first-parent",
    "--merges",
    `${from}..${head}`,
  ]);
  const newest = merges.code === 0 ? merges.stdout.split("\n")[0]?.trim() : undefined;
  if (!newest) {
    return from;
  }
  const merged = await hostGit(repoPath, ["rev-parse", "--verify", "--quiet", `${newest}^2`]);
  if (merged.code !== 0) {
    return from;
  }
  // Exit 1 means the merge had conflicts; the tree is still written.
  const tree = await hostGit(repoPath, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    from,
    merged.stdout.trim(),
  ]);
  const id = tree.code <= 1 ? tree.stdout.split("\n")[0]?.trim() : undefined;
  return id && COMMIT_ID.test(id) ? id : from;
}

const MAX_NAMED_CONFLICT_FILES = 10;

/**
 * The files where the imported head conflicts with the tip of its base
 * branch, freshly fetched into the host clone; undefined when it merges. A base that moves
 * after the import is not seen; the publish and the PR state sync catch it.
 * When the fetch or merge-tree cannot run, only a rework round that added no
 * commit to a start that already conflicted (`rework.baseConflict`) counts.
 */
async function importedBaseConflict(
  item: HandoffCard,
  headCommit: string,
  warn: (message: string) => void,
): Promise<{ files: string[] } | undefined> {
  const { hostRepoPath, worktree } = item;
  const baseRef = nodeTicketBaseRef(nodeTicketTarget(item.card) ?? {});
  const fetched = await hostGit(hostRepoPath, ["fetch", "--quiet", "origin"]);
  // merge-tree exits 1 for a conflict and for a ref it cannot read; only a conflict prints the tree.
  const merge =
    fetched.code === 0
      ? await hostGit(hostRepoPath, [
          "merge-tree",
          "--write-tree",
          "--name-only",
          "--no-messages",
          baseRef,
          headCommit,
        ])
      : fetched;
  const [tree = "", ...files] = merge.stdout.split("\n").filter(Boolean);
  if (merge.code === 0 || (merge.code === 1 && COMMIT_ID.test(tree))) {
    return merge.code === 1 ? { files: [...new Set(files)] } : undefined;
  }
  warn(
    `workboard could not check whether card ${item.card.id}'s head ${headCommit.slice(0, 12)} merges into ${baseRef}: ${(merge.stderr || merge.stdout).trim() || `exit ${merge.code}`}`,
  );
  return worktree.rework?.baseConflict === true && worktree.rework.startCommit === headCommit
    ? { files: [] }
    : undefined;
}

/** The imported range fails `git diff --check`, a mechanical check review should not have to catch. */
class ImportCheckError extends Error {
  constructor(
    readonly command: string,
    readonly output: string,
  ) {
    super(`\`${command}\` failed`);
  }
}

type ImportedBundle = {
  from: string;
  headCommit: string;
  /** A rework round whose own commits are all merges, or none. */
  reworkUnchanged?: true;
};

/**
 * Bundles the ticket branch on the node and imports it into the host clone.
 * The bundle must carry exactly the ticket branch, descend from the recorded
 * base commit, and never move an existing host branch to another commit.
 * Undefined for a first round that committed nothing, which has nothing to import.
 */
async function importNodeBundle(
  runtime: WorkboardNodeTicketRuntime,
  item: HandoffCard,
  assertCurrent: () => Promise<void>,
): Promise<ImportedBundle | undefined> {
  const { nodeId, worktree, hostRepoPath } = item;
  const git = (...args: string[]) =>
    runNodeCommand(runtime, nodeId, ["git", "-C", worktree.path, ...args]);
  const dirty = await git("status", "--porcelain");
  if (dirty) {
    throw new Error(
      `the node worktree ${worktree.path} has uncommitted changes:\n${dirty.split("\n").slice(0, 10).join("\n")}`,
    );
  }
  // Commits made off the ticket branch would not be bundled, and cleanup would lose them.
  const checkedOutRef = await git("rev-parse", "--symbolic-full-name", "HEAD");
  const worktreeHead = await git("rev-parse", "HEAD");
  if (checkedOutRef !== `refs/heads/${worktree.branch}`) {
    throw new Error(
      `the node worktree ${worktree.path} is not on ${worktree.branch} (HEAD is ${checkedOutRef || "unknown"})`,
    );
  }
  // A report-only round (say, it could not reproduce the bug): git refuses an
  // empty bundle and GitHub a PR without commits. A rework round starts from
  // its published commits, so it always has some beyond the base.
  if (!worktree.rework && worktreeHead === worktree.baseCommit) {
    await assertCurrent();
    return undefined;
  }
  // Where the branch last left main, by the node's own refs: a session that
  // pulls main mid-ticket fetched them, so they hold what it merged.
  const target = nodeTicketTarget(item.card);
  const leftMain = target
    ? await git("merge-base", worktreeHead, nodeTicketBaseRef(target)).catch(() => undefined)
    : undefined;
  const pulledMain = leftMain && COMMIT_ID.test(leftMain) ? leftMain : undefined;
  return await withNodeBundle(runtime, item, async (localBundle) => {
    const ref = `refs/heads/${worktree.branch}`;
    const heads = (await requireHostGit(hostRepoPath, ["bundle", "list-heads", localBundle]))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "));
    const headCommit = heads.length === 1 && heads[0]?.[1] === ref ? heads[0][0] : undefined;
    if (!headCommit) {
      throw new Error(`the bundle must contain only ${ref}, found: ${heads.join(", ") || "none"}`);
    }
    if (headCommit !== worktreeHead) {
      throw new Error(`the bundle head ${headCommit} is not the worktree HEAD ${worktreeHead}`);
    }
    await requireHostGit(hostRepoPath, ["fetch", "--no-write-fetch-head", localBundle, ref]);
    const ancestry = await hostGit(hostRepoPath, [
      "merge-base",
      "--is-ancestor",
      worktree.baseCommit,
      headCommit,
    ]);
    if (ancestry.code !== 0) {
      throw new Error(`${worktree.branch} does not descend from base ${worktree.baseCommit}`);
    }
    const existing = await hostGit(hostRepoPath, ["rev-parse", "--verify", "--quiet", ref]);
    const existingHead = existing.code === 0 ? existing.stdout.trim() : "";
    // A rework round answers for its own commits, not for what a reviewer pushed
    // (an "Update branch" merge carries all of main). Records from before
    // startCommit fall back to the head the host imported last.
    const roundStart = worktree.rework
      ? (worktree.rework.startCommit ?? (existingHead || worktree.baseCommit))
      : worktree.baseCommit;
    // Main pulled after the round started is not the round's work. A merge of
    // main into a rework round keeps its start, since main does not descend
    // from it; that round's range still carries the merge (accepted edge case).
    const checkFrom =
      pulledMain &&
      pulledMain !== roundStart &&
      (await hostGit(hostRepoPath, ["merge-base", "--is-ancestor", roundStart, pulledMain]))
        .code === 0
        ? pulledMain
        : roundStart;
    const check = await hostGit(hostRepoPath, ["diff", "--check", checkFrom, headCommit]);
    if (check.code !== 0 && check.stdout.trim()) {
      // A superseded card must not be blocked by its stale import.
      await assertCurrent();
      throw new ImportCheckError(
        `git diff --check ${checkFrom.slice(0, 12)}..${headCommit.slice(0, 12)}`,
        check.stdout.trim(),
      );
    }
    if (check.code !== 0) {
      throw new Error(
        `host \`git diff --check\` failed: ${check.stderr.trim() || `exit ${check.code}`}`,
      );
    }
    // Only a rework round (D54) may move the branch, and only forward from what it published.
    if (
      existingHead &&
      existingHead !== headCommit &&
      (!worktree.rework ||
        (await hostGit(hostRepoPath, ["merge-base", "--is-ancestor", existingHead, headCommit]))
          .code !== 0)
    ) {
      throw new Error(
        `the host clone already has ${worktree.branch} at ${existingHead}; delete or rename it`,
      );
    }
    await assertCurrent();
    if (existingHead !== headCommit) {
      // The old value makes git refuse if another writer moved or created the ref meanwhile.
      await requireHostGit(hostRepoPath, ["update-ref", ref, headCommit, existingHead]);
    }
    // The round's own commits: --first-parent leaves out what a merge brings
    // in from main. Only a recorded start commit bounds the round; the
    // fallback head moves with a retried import. Accepted edge cases: a merge
    // carrying manual conflict-resolution edits, or merging a side branch of
    // the agent's own commits, counts as unchanged. The count only feeds the
    // trust KPIs, so a failed count leaves the round counted as rework.
    const startCommit = worktree.rework?.startCommit;
    const ownCommits = startCommit
      ? await hostGit(hostRepoPath, [
          "rev-list",
          "--count",
          "--first-parent",
          "--no-merges",
          `${startCommit}..${headCommit}`,
        ])
      : undefined;
    const reworkUnchanged = ownCommits?.code === 0 && ownCommits.stdout.trim() === "0";
    return { from: checkFrom, headCommit, ...(reworkUnchanged ? { reworkUnchanged: true } : {}) };
  });
}

/** The import is confirmed on the host, so the node's worktree, branch, and bundle can go. */
async function cleanupNodeTicket(
  runtime: WorkboardNodeTicketRuntime,
  item: HandoffCard,
): Promise<void> {
  const { nodeId, repoPath, worktree, bundlePath } = item;
  await runNodeCommand(runtime, nodeId, [
    "git",
    "-C",
    repoPath,
    "worktree",
    "remove",
    worktree.path,
  ]);
  await runNodeCommand(runtime, nodeId, ["git", "-C", repoPath, "branch", "-D", worktree.branch]);
  await runNodeCommand(runtime, nodeId, ["rm", "-f", bundlePath]);
  // The grill session's copy of the branch; the imported branch supersedes it.
  await hostGit(item.hostRepoPath, ["update-ref", "-d", grillBranchRef(item.card.id)]);
}

async function runNodeTicketHandoff(params: {
  runtime: WorkboardNodeTicketRuntime;
  store: WorkboardStore;
  item: HandoffCard;
  now: () => number;
  warn: (message: string) => void;
}): Promise<void> {
  const { runtime, store, item } = params;
  const { card, worktree } = item;
  const claim = card.metadata?.claim;
  const scope = claim ? { ownerId: claim.ownerId, token: claim.token } : undefined;
  if (worktree.handoff.phase === "pending") {
    let imported: ImportedBundle | undefined;
    try {
      imported = await importNodeBundle(runtime, item, async () => {
        // The card may have been cancelled or re-dispatched while the bundle travelled.
        const current = await store.get(card.id);
        const fresh = current ? handoffCard(current) : undefined;
        if (
          !fresh ||
          fresh.nodeId !== item.nodeId ||
          fresh.repoPath !== item.repoPath ||
          fresh.hostRepoPath !== item.hostRepoPath ||
          fresh.worktree.path !== worktree.path ||
          fresh.worktree.branch !== worktree.branch ||
          fresh.worktree.baseCommit !== worktree.baseCommit ||
          fresh.worktree.handoff.phase !== "pending" ||
          current?.metadata?.claim?.token !== claim?.token
        ) {
          throw new HandoffSupersededError();
        }
      });
    } catch (error) {
      if (error instanceof HandoffSupersededError) {
        return;
      }
      if (error instanceof ImportCheckError) {
        await store.addProof(
          card.id,
          {
            label: "import check",
            status: "failed",
            command: error.command,
            note: capText(error.output, MAX_PROOF_NOTE_CHARS),
          },
          scope,
        );
        // The reason becomes a comment the re-run session sees cut to 400
        // characters, so the command and its output come first. The output
        // is capped inside the fence, so the fence always closes. The fence
        // length is bounded so a backtick-heavy diff cannot eat the budget.
        const lead = `Import check: ${error.message}; fix it with a new commit in the same worktree, then re-run the card to import again.`;
        const fence = "`".repeat(
          Math.min(
            MAX_IMPORT_CHECK_FENCE,
            Math.max(3, ...(error.output.match(/`+/g) ?? []).map((run) => run.length + 1)),
          ),
        );
        await store.block(
          card.id,
          {
            reason: `${lead}\n${fence}\n${capText(error.output, MAX_BLOCK_REASON_CHARS - lead.length - 2 * fence.length - 3) ?? ""}\n${fence}`,
          },
          scope,
        );
        return;
      }
      await store.block(
        card.id,
        {
          reason: `Bundle import failed: ${formatErrorMessage(error)}\nFix the cause, then re-run the card; the next run reuses the node worktree and imports again.`,
        },
        scope,
      );
      return;
    }
    if (!imported) {
      await store.addProof(
        card.id,
        {
          label: "bundle import",
          status: "skipped",
          note: `No commits beyond ${worktree.baseCommit.slice(0, 12)}: report-only round, nothing to import or publish`,
        },
        scope,
      );
      // Without a handoff the card is a plain review card: done closes it
      // without a PR, and trust KPIs count it neither imported nor accepted.
      // Accepted edge case: a restart before the move to review leaves the
      // card running without a handoff, so the idle sweep blocks it; a re-run
      // settles it again.
      await store.setNodeHandoff(card.id, { worktreePath: worktree.path }, scope);
    } else {
      const { headCommit } = imported;
      const range = `${worktree.baseCommit.slice(0, 12)}..${headCommit.slice(0, 12)}`;
      await store.addProof(
        card.id,
        {
          label: "bundle import",
          status: "passed",
          command: `git fetch wb-${card.id}.bundle ${worktree.branch}`,
          note: `Imported ${worktree.branch} ${range} into ${item.hostRepoPath}`,
        },
        scope,
      );
      // The diffstat only informs the operator; the import stands without it.
      const reviewFrom = await roundReviewFrom(item.hostRepoPath, imported.from, headCommit);
      const numstat = await hostGit(item.hostRepoPath, [
        "diff",
        "--numstat",
        "-z",
        "-M",
        reviewFrom,
        headCommit,
      ]);
      if (numstat.code === 0) {
        await store.recordNodeRound(
          card.id,
          {
            worktreePath: worktree.path,
            changes: parseNumstat(numstat.stdout, reviewFrom, headCommit),
          },
          scope,
        );
      } else {
        params.warn(
          `workboard could not record the changed files of card ${card.id}: ${numstat.stderr.trim() || `exit ${numstat.code}`}`,
        );
      }
      const baseConflict = card.metadata?.automation?.probe
        ? undefined
        : await importedBaseConflict(item, headCommit, params.warn);
      const orchestration = await store.boardOrchestration(cardBoardId(card));
      const verifier = orchestration?.verifier;
      const crossVerify = crossVerifies(card, worktree, orchestration);
      await store.setNodeHandoff(
        card.id,
        {
          worktreePath: worktree.path,
          handoff: {
            phase: "imported",
            headCommit,
            importedAt: params.now(),
            ...(verifier ? { verify: true as const } : {}),
            ...(crossVerify ? { crossVerify: true as const } : {}),
            ...(baseConflict ? { baseConflict } : {}),
          },
          ...(imported.reworkUnchanged ? { reworkUnchanged: true } : {}),
        },
        scope,
      );
      if (baseConflict) {
        const named = baseConflict.files.slice(0, MAX_NAMED_CONFLICT_FILES).join(", ");
        const more = baseConflict.files.length - MAX_NAMED_CONFLICT_FILES;
        const cause = named
          ? `conflicts in ${named}${more > 0 ? ` and ${more} more` : ""}`
          : `this round added no commit to ${headCommit.slice(0, 12)}, the PR head it started from, which already conflicted`;
        await store.addComment(
          card.id,
          {
            body: `The imported head ${headCommit.slice(0, 12)} does not merge into its base branch ${nodeTicketBaseRef(nodeTicketTarget(card) ?? {})}: ${cause}. An agent cannot accept it; rework it to merge the base branch, or accept it and resolve the conflict on GitHub.`,
          },
          scope,
        );
      }
    }
  }
  try {
    await cleanupNodeTicket(runtime, item);
  } catch (error) {
    await store.addComment(
      card.id,
      {
        body: `Node cleanup after the import failed; remove it on ${item.nodeId} by hand: ${formatErrorMessage(error)}`,
      },
      scope,
    );
  }
  await moveEndedNodeRoundToReview(store, card, params.now());
}

/**
 * A ticket moved to done while it waits with questions or on a grilling
 * answer has nothing to publish yet.
 */
function unansweredDone(
  card: WorkboardCard,
): { worktreePath: string; phase: "questions" | "grilling" } | undefined {
  const worktree = nodeTicketTarget(card)?.worktree;
  const phase = worktree?.handoff?.phase;
  if (card.status !== "done" || card.metadata?.archivedAt || !worktree) {
    return undefined;
  }
  return phase === "questions" || phase === "grilling"
    ? { worktreePath: worktree.path, phase }
    : undefined;
}

/**
 * Archives an ended probe with its notice. A probe that stopped to ask keeps
 * a node worktree nobody resumes, so it goes too; an imported one's import
 * already removed it.
 */
async function endNodeProbe(params: {
  store: WorkboardStore;
  runtime: WorkboardNodeTicketRuntime;
  card: WorkboardCard;
  end: NodeProbeEnd;
  verifier: WorkboardVerifierSettings | undefined;
  warn: (message: string) => void;
}): Promise<void> {
  const { card, end } = params;
  const archived = await params.store.archiveNodeProbe(card.id, {
    body: nodeProbeNotice(card, end),
    applies: (current) =>
      nodeProbeEnd(current, params.verifier)?.worktree.path === end.worktree.path,
  });
  const target = nodeTicketTarget(card);
  if (!archived || !target || end.outcome === "done") {
    return;
  }
  const git = (...args: string[]) =>
    runNodeCommand(params.runtime, target.nodeId, ["git", "-C", target.repoPath, ...args]);
  try {
    await git("worktree", "remove", "--force", end.worktree.path);
    await git("branch", "-D", end.worktree.branch);
  } catch (error) {
    params.warn(
      `workboard: could not remove the node worktree ${end.worktree.path} of probe ${card.id}: ${formatErrorMessage(error)}`,
    );
  }
}

/**
 * Owns moving finished node tickets from a pending handoff to review,
 * verifying imported rounds on a board with a verifier, archiving ended
 * probes instead of waking their review, accepted ones from
 * done to a draft PR, reopened published ones into their next rework round,
 * answered ones back into their session, and handed-off grillings into their
 * grill session. The agent_end report and card changes start it right away
 * and the lifecycle sweep resumes it after a restart; each card runs at most
 * once at a time. Every 10 minutes a pass also syncs published PRs' GitHub
 * state.
 */
export function createNodeTicketHandoffs(params: {
  store: WorkboardStore;
  runtime: WorkboardNodeTicketRuntime;
  /** The Gateway's current config, which review previews resolve their env against. */
  config: () => OpenClawConfig;
  github: WorkboardGitHubAccess;
  start: WorkboardNodeTicketStart;
  /** Wakes the board automation once a card in review is ready for its review. */
  onReview?: (card: WorkboardCard) => Promise<void>;
  /** The session owner's view, which says whether a grill or verifier session is still replying. */
  readSessions?: WorkboardLifecycleSessionReader;
  now?: () => number;
}) {
  const inFlight = new Set<string>();
  const now = params.now ?? Date.now;
  const syncPullRequests = createPullRequestStateSync({ ...params, now });
  const syncPreviews = createNodePreviews({
    store: params.store,
    runtime: params.runtime,
    config: params.config,
    now,
  });
  const verifiersOf = (card: WorkboardCard) => async () =>
    await params.store.boardOrchestration(cardBoardId(card));
  /**
   * The review a card in review waits on: its verifications where the board
   * has verifiers, and the board automation's review (`onReview`) once they
   * are done or when there are none. A finished verification can lead to the
   * next one (a rung c round's cross-verification), so steps run until one
   * is still running or none is left.
   */
  const reviewReached = async (card: WorkboardCard, warn: (message: string) => void) => {
    const readVerifiers = verifiersOf(card);
    let current: WorkboardCard | undefined = card;
    for (
      let step = await nodeVerificationStep(card, readVerifiers);
      step && current;
      step = current ? await nodeVerificationStep(current, readVerifiers) : undefined
    ) {
      const ran = await runNodeVerification(
        {
          store: params.store,
          runtime: params.runtime,
          readSessions: params.readSessions,
          card: current,
          verifiers: readVerifiers,
          now,
          warn,
        },
        step,
      );
      if (ran === "running") {
        return;
      }
      current = await params.store.get(card.id);
    }
    // A probe is archived when its round ended; nobody reviews it.
    if (current?.metadata?.automation?.probe) {
      const verifier = (await readVerifiers())?.verifier;
      const probeEnd = nodeProbeEnd(current, verifier);
      if (probeEnd) {
        await endNodeProbe({
          store: params.store,
          runtime: params.runtime,
          card: current,
          end: probeEnd,
          verifier,
          warn,
        });
      }
      return;
    }
    if (current?.status === "review" && !current.metadata?.archivedAt) {
      await params.onReview?.(current);
    }
  };
  return {
    async resume(warn: (message: string) => void): Promise<void> {
      for (const card of await params.store.list()) {
        const item = handoffCard(card);
        const publish = item ? undefined : publishCandidate(card);
        // A probe never gets answers, a grill session, or a review.
        const probing = !item && !publish && card.metadata?.automation?.probe !== undefined;
        const probeVerifier = probing ? (await verifiersOf(card)())?.verifier : undefined;
        const probeEnd = probing ? nodeProbeEnd(card, probeVerifier) : undefined;
        // The queue drain below owns a queued reopen's recheck and start.
        const reopen =
          item || publish || probeEnd || card.startRequest
            ? undefined
            : nodeTicketReopen(card, now());
        const unanswered = probeEnd ? undefined : unansweredDone(card);
        const grilling = probeEnd ? undefined : nodeGrillSessionToOpen(card);
        const verifying =
          item || publish || probeEnd || reopen || unanswered || grilling
            ? undefined
            : await nodeVerificationStep(card, verifiersOf(card));
        if (
          (!item && !publish && !probeEnd && !reopen && !unanswered && !grilling && !verifying) ||
          inFlight.has(card.id)
        ) {
          continue;
        }
        inFlight.add(card.id);
        try {
          if (item) {
            await runNodeTicketHandoff({
              runtime: params.runtime,
              store: params.store,
              item,
              now,
              warn,
            });
            const current = await params.store.get(card.id);
            if (current?.status === "review") {
              await reviewReached(current, warn);
            }
          } else if (probeEnd) {
            await endNodeProbe({
              store: params.store,
              runtime: params.runtime,
              card,
              end: probeEnd,
              verifier: probeVerifier,
              warn,
            });
          } else if (verifying) {
            await reviewReached(card, warn);
          } else if (publish) {
            await publishNodeTicket({
              store: params.store,
              github: params.github,
              item: publish,
              now,
            });
          } else if (reopen) {
            await reopenNodeTicket({
              store: params.store,
              github: params.github,
              start: params.start,
              card,
              now,
            });
          } else if (grilling) {
            await openNodeGrillSession({
              store: params.store,
              runtime: params.runtime,
              readSessions: params.readSessions,
              card,
              worktree: grilling,
              warn,
            });
          } else if (unanswered?.phase === "grilling") {
            // The grill session's last reply is the result, so a reply still
            // running keeps the grilling live; a later pass or the sweep ends it.
            const read = await readNodeGrillResult(
              params.runtime,
              params.readSessions,
              nodeTicketTarget(card)?.worktree?.grill?.sessionKey,
            );
            if (read.replying) {
              continue;
            }
            // The card change this move makes finds the card in flight, so its reopen runs here.
            const moved = await params.store.endNodeGrillMovedToDone(card.id, {
              ...unanswered,
              result: read.result,
            });
            if (moved) {
              await reopenNodeTicket({
                store: params.store,
                github: params.github,
                start: params.start,
                card: moved,
                now,
              });
            }
          } else if (unanswered) {
            const { worktreePath } = unanswered;
            await params.store.addNodeTicketNotice(card.id, {
              worktreePath,
              status: "review",
              body: "This ticket stopped with open questions, so there is nothing to publish yet. Answer them in a comment and move it to todo, or archive the card; its node worktree stays until removed by hand.",
              applies: (current) => {
                const still = unansweredDone(current);
                return still?.phase === "questions" && still.worktreePath === worktreePath;
              },
            });
          }
        } catch (error) {
          warn(`workboard node handoff failed for card ${card.id}: ${formatErrorMessage(error)}`);
        } finally {
          inFlight.delete(card.id);
        }
      }
      // Oldest request first; a card whose route is still full does not hold
      // back a later one on a route with a free slot. A slot that frees while
      // the pass walks the queue goes to the oldest card waiting for it, on the
      // pass that change triggers, not to a later card this pass reaches first.
      const cards = await params.store.list();
      const queue = cards
        .filter((card) => card.startRequest)
        .toSorted(
          (left, right) =>
            (left.startRequest?.requestedAt ?? 0) - (right.startRequest?.requestedAt ?? 0),
        );
      const slots = await params.store.nodeTicketSlots(queue);
      const fullSlots = new Set<string>();
      for (const card of queue) {
        const key = slotKey(slots.get(card.id));
        if (inFlight.has(card.id) || fullSlots.has(POOL_SLOT) || fullSlots.has(key)) {
          continue;
        }
        inFlight.add(card.id);
        try {
          // A queued reopen reads its PR only when the dispatcher would start
          // it now, so a card held by any wait reads GitHub once per start,
          // not on every pass.
          let full: WorkboardSlotFull | undefined;
          if (!nodeTicketReopen(card, now())) {
            full = await drainStartQueue({ store: params.store, start: params.start, card });
          } else {
            const { wait } = await params.start(card.id, "probe");
            full = wait
              ? wait.kind === "slot"
                ? wait.full
                : undefined
              : await reopenNodeTicket({
                  store: params.store,
                  github: params.github,
                  start: params.start,
                  card,
                  now,
                  queue: "drain",
                });
          }
          if (full) {
            fullSlots.add(full === "slot_busy" ? POOL_SLOT : key);
          }
        } catch (error) {
          warn(`workboard queued start failed for card ${card.id}: ${formatErrorMessage(error)}`);
        } finally {
          inFlight.delete(card.id);
        }
      }
      await syncPullRequests(warn);
    },
    /**
     * Brings review previews in line with the cards. Kept out of `resume`: a
     * preview's `up` can run for minutes, and `resume` runs as a store
     * operation the store's close waits for.
     */
    syncPreviews,
  };
}

export type WorkboardNodeTicketHandoffs = ReturnType<typeof createNodeTicketHandoffs>;

import type {
  WorkboardAutoMergeWait,
  WorkboardAutoMergeWaitCause,
  WorkboardAutoMergeWaitRecord,
  WorkboardBoardSummary,
  WorkboardCard,
  WorkboardOrchestrationSettings,
  WorkboardReviewDecision,
} from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CHECK_ROLLUP_FIELDS,
  type CommitChecks,
  commitChecks,
  type FailedCheck,
  hiddenCheckRun,
} from "./github-checks.js";
import { matchHeldPaths } from "./held-paths.js";
import {
  GITHUB_PULL_URL_PATTERN,
  githubApi,
  githubRepo,
  markReadyForReview,
  type WorkboardGitHubAccess,
} from "./node-ticket-publish.js";
import { nodeTicketTarget, type WorkboardNodeTicketRuntime } from "./node-ticket.js";
import { type PublishedReviewRound, publishedReviewRounds } from "./review-decisions.js";
import { cardBoardId } from "./store-card-helpers.js";
import type { WorkboardStore } from "./store.js";

// Bounds one read of a long queue; the PRs behind it wait for the next pass.
const MAX_CANDIDATES_PER_REPO = 10;
// Each file carries its patch, and the response limit is 1 MiB.
const PULL_FILES_PER_PAGE = 30;
// GitHub lists at most 3000 files per PR; a larger diff is held as unknown.
const MAX_PULL_FILE_PAGES = 100;
// A failure notice names this many failed checks.
const MAX_NAMED_CHECKS = 5;
// GitHub cancels an Actions job after 6 hours (its default timeout), so checks
// still unfinished after that are queued, waiting for approval, or paused.
const CHECKS_STUCK_MS = 6 * 60 * 60_000;
// The longest a plugin approval waits for the operator.
const MERGE_APPROVAL_TIMEOUT_MS = 600_000;
// Workflow run conclusions the merge step re-runs.
const FAILED_CONCLUSIONS: ReadonlySet<unknown> = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);

type AutoMergeCandidate = {
  card: WorkboardCard;
  hostRepoPath: string;
  url: string;
  repo: string;
  number: number;
  /** The accepted commit; the merge names it so nothing else merges. */
  headCommit: string;
  publishedAt: number;
  /** The board's one-way-door paths; empty when it has none. */
  heldPaths: readonly string[];
  /**
   * The board merges every accepted round (`mergeAccepted`): a draft is
   * marked ready, failed runs are re-run once, and a conflict passes over.
   */
  mergeAccepted: boolean;
  /** Why the operator delegate's accept waits for the operator's merge. */
  operatorMerge?: string;
  checksRerunHead?: string;
  /** The PR state sync already reopened this publish for a conflict round. */
  conflictReworked: boolean;
  wait?: WorkboardAutoMergeWaitRecord;
};

type BoardMergePolicy = Pick<
  WorkboardOrchestrationSettings,
  "heldPaths" | "mergeAccepted" | "mergeAcceptedSince" | "operatorDelegate" | "verifier"
>;

/**
 * Why a published round the operator delegate accepted did not earn a merge,
 * the way an agent's accept at rung b or c must: an accept verdict posted by
 * someone other than the delegate, and a passed verification when the round
 * recorded one or the board has a verifier. A cross-verification the round
 * recorded must have passed too.
 */
function unpassedRound(
  round: PublishedReviewRound | undefined,
  board: BoardMergePolicy,
  rows: readonly WorkboardReviewDecision[],
  decision: Extract<WorkboardReviewDecision, { kind: "operator_decision" }>,
): string | undefined {
  if (round?.verdict !== "accept") {
    return round?.verdict === "rework"
      ? "the board automation's verdict was rework"
      : "the board automation posted no verdict";
  }
  const verdictBy = rows
    .slice(0, rows.indexOf(decision))
    .findLast((row) => row.kind === "verdict" && row.round === decision.round)?.actor;
  if (verdictBy === decision.delegate) {
    return "the operator delegate posted the round's verdict itself";
  }
  if (round.verification ? round.verification.verdict !== "pass" : board.verifier) {
    return round.verification
      ? `the round's verification did not pass (${round.verification.verdict})`
      : "the round has no verification";
  }
  if (round.crossVerification && round.crossVerification.verdict !== "pass") {
    return `the round's cross-verification did not pass (${round.crossVerification.verdict})`;
  }
  return undefined;
}

/**
 * A done ticket whose published PR is open and whose last round an agent
 * accepted at rung c, or, on a `mergeAccepted` board, whose last decision
 * was the operator's or the board's operator delegate's accept made since the
 * board turned it on, with its PR open or a draft. The delegate's accept
 * carries `operatorMerge` unless its round passed {@link unpassedRound}.
 * Otherwise an agent's own accept below rung c, a rework verdict, a draft, and
 * an archived card never merge here.
 */
function autoMergeCandidate(
  card: WorkboardCard,
  board: BoardMergePolicy | undefined,
): AutoMergeCandidate | undefined {
  const target = nodeTicketTarget(card);
  const worktree = target?.worktree;
  const handoff = worktree?.handoff;
  const latest = publishedReviewRounds(card).at(-1);
  const decision = card.reviewDecisions?.findLast((row) => row.kind === "operator_decision");
  const mergeAccepted = board?.mergeAccepted === true;
  const state = handoff?.phase === "published" ? handoff.pullRequest?.state : undefined;
  const rungC = latest?.decidedBy === "agent" && latest.verdict === "accept" && latest.rung === "c";
  const delegateId = board?.operatorDelegate?.agentId;
  const delegated = delegateId !== undefined && decision?.delegate === `agent:${delegateId}`;
  const boardAccepted =
    mergeAccepted &&
    decision?.kind === "operator_decision" &&
    decision.outcome === "accept" &&
    decision.published &&
    decision.decidedAt !== undefined &&
    decision.decidedAt >= (board.mergeAcceptedSince ?? Number.POSITIVE_INFINITY) &&
    decision.actor === "operator" &&
    (decision.delegate === undefined || delegated);
  const operatorMerge =
    boardAccepted && !rungC && delegated
      ? unpassedRound(latest, board, card.reviewDecisions ?? [], decision)
      : undefined;
  const accepted = rungC || boardAccepted;
  if (
    !target ||
    handoff?.phase !== "published" ||
    !(state === "open" || (mergeAccepted && state === "draft")) ||
    card.status !== "done" ||
    card.metadata?.archivedAt ||
    !accepted
  ) {
    return undefined;
  }
  const match = GITHUB_PULL_URL_PATTERN.exec(handoff.pullRequestUrl);
  const wait = handoff.pullRequest?.autoMergeWait;
  return match?.[1] && match[2]
    ? {
        card,
        hostRepoPath: target.hostRepoPath,
        url: handoff.pullRequestUrl,
        repo: match[1].toLowerCase(),
        number: Number(match[2]),
        headCommit: handoff.headCommit,
        publishedAt: handoff.publishedAt,
        heldPaths: board?.heldPaths ?? [],
        mergeAccepted,
        ...(operatorMerge ? { operatorMerge } : {}),
        ...(handoff.pullRequest?.checksRerunHead
          ? { checksRerunHead: handoff.pullRequest.checksRerunHead }
          : {}),
        conflictReworked: handoff.conflictReworkAt !== undefined,
        ...(wait ? { wait } : {}),
      }
    : undefined;
}

type PullRead = {
  /** The GraphQL node id the ready mutation takes. */
  id?: string;
  isDraft?: boolean;
  state?: string;
  mergeable?: string;
  headCommit?: string;
  checks?: CommitChecks;
  changedFiles?: number;
};

function pullRead(value: unknown): PullRead {
  if (!isRecord(value)) {
    return {};
  }
  const nodes =
    isRecord(value.commits) && Array.isArray(value.commits.nodes) ? value.commits.nodes : [];
  const last = nodes.at(-1);
  const checks = isRecord(last) ? commitChecks(last.commit) : undefined;
  return {
    ...(typeof value.id === "string" ? { id: value.id } : {}),
    ...(value.isDraft === true ? { isDraft: true } : {}),
    ...(typeof value.state === "string" ? { state: value.state } : {}),
    ...(typeof value.mergeable === "string" ? { mergeable: value.mergeable } : {}),
    ...(typeof value.headRefOid === "string" ? { headCommit: value.headRefOid } : {}),
    ...(checks ? { checks } : {}),
    ...(typeof value.changedFiles === "number" ? { changedFiles: value.changedFiles } : {}),
  };
}

/**
 * The base branch head's checks and each candidate PR's state, in one GraphQL
 * read. A check run hidden from the token reads as a real red.
 */
async function readQueue(
  github: WorkboardGitHubAccess,
  token: string,
  repo: string,
  numbers: readonly number[],
): Promise<{ baseChecks?: CommitChecks; pulls: PullRead[] }> {
  const [owner, name] = repo.split("/");
  const pulls = numbers
    .map(
      (number, index) =>
        `p${index}: pullRequest(number: ${number}) { id isDraft state mergeable headRefOid changedFiles commits(last: 1) { nodes { commit { ${CHECK_ROLLUP_FIELDS} } } } }`,
    )
    .join("\n");
  const reply = await githubApi(github, token, "POST", "/graphql", {
    query: `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit { ${CHECK_ROLLUP_FIELDS} } } }
    ${pulls}
  }
}`,
    variables: { owner, name },
  });
  const errors = isRecord(reply) && Array.isArray(reply.errors) ? reply.errors : [];
  const failure = errors.find((error) => !hiddenCheckRun(error));
  if (failure) {
    throw new Error(`GitHub GraphQL: ${JSON.stringify(failure).slice(0, 300)}`);
  }
  const repository = isRecord(reply) && isRecord(reply.data) ? reply.data.repository : undefined;
  const branch = isRecord(repository) ? repository.defaultBranchRef : undefined;
  const baseChecks = commitChecks(isRecord(branch) ? branch.target : undefined);
  return {
    ...(baseChecks ? { baseChecks } : {}),
    pulls: numbers.map((_, index) =>
      pullRead(isRecord(repository) ? repository[`p${index}`] : undefined),
    ),
  };
}

/**
 * Whether the PR's diff touches a held path. `unknown` is a list GitHub did
 * not give whole: a failed read, a page cap, or fewer files than the PR
 * reports; it holds the merge like a match, without a record.
 */
type HeldPathResult =
  | { kind: "held"; paths: string[] }
  | { kind: "clear" }
  | { kind: "unknown"; detail: string };

/**
 * Reads the PR's changed files through the REST list, which names both
 * sides of a rename and a deleted file, and matches them against the held
 * paths. The GraphQL `changedFiles` count proves the paged list complete.
 */
async function readHeldPaths(
  github: WorkboardGitHubAccess,
  token: string,
  repo: string,
  candidate: AutoMergeCandidate,
  changedFiles: number | undefined,
): Promise<HeldPathResult> {
  if (changedFiles === undefined) {
    return { kind: "unknown", detail: "GitHub did not report the PR's file count" };
  }
  const files: string[] = [];
  let listed = 0;
  try {
    for (let page = 1; page <= MAX_PULL_FILE_PAGES; page += 1) {
      const reply = await githubApi(
        github,
        token,
        "GET",
        `/repos/${repo}/pulls/${candidate.number}/files?per_page=${PULL_FILES_PER_PAGE}&page=${page}`,
      );
      const entries = Array.isArray(reply) ? reply : [];
      listed += entries.length;
      for (const entry of entries) {
        if (!isRecord(entry) || typeof entry.filename !== "string") {
          return { kind: "unknown", detail: "GitHub listed a file without a name" };
        }
        if (entry.status === "renamed" && typeof entry.previous_filename !== "string") {
          return {
            kind: "unknown",
            detail: `GitHub listed ${entry.filename} as renamed without its old name`,
          };
        }
        for (const path of [entry.filename, entry.previous_filename]) {
          if (typeof path === "string" && !files.includes(path)) {
            files.push(path);
          }
        }
      }
      if (entries.length < PULL_FILES_PER_PAGE) {
        break;
      }
    }
  } catch (error) {
    return { kind: "unknown", detail: formatErrorMessage(error) };
  }
  if (listed !== changedFiles) {
    return {
      kind: "unknown",
      detail: `GitHub listed ${listed} of the PR's ${changedFiles} changed files`,
    };
  }
  const paths = matchHeldPaths(candidate.heldPaths, files);
  return paths.length ? { kind: "held", paths } : { kind: "clear" };
}

type WorkflowRun = { id: number; completed: boolean; failed: boolean };

/** The head's GitHub Actions workflow runs. */
async function readWorkflowRuns(
  github: WorkboardGitHubAccess,
  token: string,
  repo: string,
  headCommit: string,
): Promise<WorkflowRun[]> {
  const reply = await githubApi(
    github,
    token,
    "GET",
    `/repos/${repo}/actions/runs?head_sha=${headCommit}&per_page=100`,
  );
  const runs = isRecord(reply) && Array.isArray(reply.workflow_runs) ? reply.workflow_runs : [];
  return runs.flatMap((run) =>
    isRecord(run) && typeof run.id === "number"
      ? [
          {
            id: run.id,
            completed: run.status === "completed",
            failed: FAILED_CONCLUSIONS.has(run.conclusion),
          },
        ]
      : [],
  );
}

function namedChecks(checks: readonly FailedCheck[]): string {
  const named = checks
    .slice(0, MAX_NAMED_CHECKS)
    .map((check) => (check.url ? `[${check.name}](${check.url})` : `\`${check.name}\``));
  const more = checks.length - named.length;
  return `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** A wait the operator is told about; `checks_pending` is recorded without a notice. */
type NoticedWait = Exclude<WorkboardAutoMergeWaitCause, { reason: "checks_pending" }>;

const WAIT_NOTICES: Record<
  Exclude<
    WorkboardAutoMergeWait,
    "held_path" | "checks_billing" | "checks_rerun" | "checks_pending" | "checks_stuck"
  >,
  string
> = {
  base_red:
    "the base branch's checks are red, so the merge queue is halted. It resumes on its own once the base branch is green again.",
  checks_failed:
    "this PR's checks failed. It stays open for the operator; the PRs behind it merge meanwhile.",
  checks_missing:
    "this PR's head has no checks, and Workboard merges only a PR whose checks passed. It stays open for the operator.",
  head_moved:
    "the PR's head is no longer the accepted commit, so Workboard will not merge it. It stays open for the operator.",
  operator_merge:
    "this round needs the operator's merge. The operator delegate accepted it, and the round did not pass review and verification. Merge the PR on GitHub once it is ready.",
  conflict:
    "the PR conflicts with its base branch, and its one conflict round already ran, so move the card to todo to run another merge round. It merges once that round is accepted.",
};

function waitNotice(wait: NoticedWait): string {
  switch (wait.reason) {
    case "held_path":
      return `the PR touches a held path (${wait.paths.map((path) => `\`${path}\``).join(", ")}), which only the operator merges. It stays open for the operator; the PRs behind it merge meanwhile.`;
    case "checks_rerun":
      return "this PR's checks failed, so Workboard re-ran the failed jobs once. It merges if they pass.";
    case "checks_billing":
      return "GitHub refused to run checks because the account's Actions budget is spent, so the red is not a real failure. Workboard asks the operator to approve this merge without CI, again after a Gateway restart until answered, and merges it on approval; denied or unanswered, it stays open for the operator.";
    case "checks_stuck":
      return "this PR's checks have not finished 6 hours after Workboard first saw them unfinished, and the merge waits for them. A queued, paused, or approval-waiting workflow does not finish on its own; check the PR's runs on GitHub.";
    default:
      return WAIT_NOTICES[wait.reason];
  }
}

/**
 * Merges agent-accepted rung c PRs, and the PRs the operator or the board's
 * operator delegate accepted on a `mergeAccepted` board (FAC-79), one at a
 * time, oldest publish first, per repository (rung c, D37). A pass merges at
 * most one PR per repository and only while the base branch's head checks are
 * green: right after a merge its merge commit's checks are pending, so the
 * next PR waits for them, and
 * a red base branch halts the queue until it is green again. A candidate
 * merges when GitHub reports it open and mergeable, its head is still the
 * accepted commit, its own checks passed, and, on a board with `heldPaths`,
 * its diff touches none of them; the merge names that commit, so a push that
 * lands meanwhile makes GitHub refuse it. Pending checks or an unknown
 * mergeability hold the queue, and checks still pending 6 hours after the
 * queue first saw them get one notice per head; a conflict is the PR state
 * sync's to reopen.
 * Failed or missing checks, a moved head, and a held path pass the PR over
 * with a notice, once per cause; a file list GitHub did not give whole holds
 * the PR with a warning until a later pass reads it. On a `mergeAccepted`
 * board the delegate's accept of a round that did not pass review and
 * verification is passed over with a notice; a draft is marked ready and
 * merges on a later pass; failed workflow runs are re-run once per head, once
 * every run at the head completed; and a conflict passes over to the PR state
 * sync's reopen instead of holding the queue, with a notice once that reopen
 * was spent. A red GitHub only reports because it refused to start the jobs
 * for billing is no failure: on the base branch it does not halt the queue,
 * and a PR whose failed checks are all such jobs, or the oldest PR while the
 * base branch is such a red, is held for the operator's approval until
 * answered once per head. The merge is recorded with the merge facts the
 * regression watch reads. A failure warns, and the next pass retries.
 */
export async function runAutoMergeQueue(params: {
  store: Pick<WorkboardStore, "recordMerge" | "setAutoMergeWait" | "get" | "addComment">;
  github: WorkboardGitHubAccess;
  cards: readonly WorkboardCard[];
  boards: ReadonlyArray<Pick<WorkboardBoardSummary, "id" | "orchestration">>;
  /** Asks the operator to approve a merge without CI; absent, the PR waits for a merge on GitHub. */
  approveMerge?: MergeApproval;
  now: () => number;
  warn: (message: string) => void;
}): Promise<void> {
  const boards = new Map(params.boards.map((board) => [board.id, board.orchestration]));
  const candidates = params.cards
    .flatMap((card) => autoMergeCandidate(card, boards.get(cardBoardId(card))) ?? [])
    .toSorted((a, b) => a.publishedAt - b.publishedAt);
  const wait = async (
    candidate: AutoMergeCandidate,
    cause: NoticedWait,
    detail?: string,
    checksRerunHead?: string,
  ) =>
    await params.store.setAutoMergeWait(candidate.card.id, {
      pullRequestUrl: candidate.url,
      at: params.now(),
      wait: cause,
      notice: `**Auto-merge waits:** ${waitNotice(cause)}${detail ? ` ${detail}` : ""}`,
      ...(checksRerunHead ? { checksRerunHead } : {}),
    });
  const byRepo = new Map<string, { token: string; queue: AutoMergeCandidate[] }>();
  const hosts = new Map<string, Promise<{ repo: string; token: string }>>();
  for (const candidate of candidates) {
    if (candidate.operatorMerge) {
      if (candidate.wait?.reason !== "operator_merge") {
        await wait(candidate, { reason: "operator_merge" }, `Why: ${candidate.operatorMerge}.`);
      }
      continue;
    }
    const host =
      hosts.get(candidate.hostRepoPath) ?? githubRepo(params.github, candidate.hostRepoPath);
    hosts.set(candidate.hostRepoPath, host);
    try {
      const { repo, token } = await host;
      // A re-pointed origin must not merge in another repository.
      if (candidate.repo !== repo.toLowerCase()) {
        continue;
      }
      const entry = byRepo.get(repo) ?? { token, queue: [] };
      entry.queue.push(candidate);
      byRepo.set(repo, entry);
    } catch (error) {
      params.warn(
        `workboard auto-merge skipped ${candidate.card.id}: ${formatErrorMessage(error)}`,
      );
    }
  }
  /**
   * Unfinished checks at the accepted head: the first sight is recorded
   * without a notice, and the operator is told once per head when they are
   * still unfinished {@link CHECKS_STUCK_MS} later.
   */
  const checksPending = async (candidate: AutoMergeCandidate) => {
    const current = candidate.wait;
    const atHead =
      current && "headCommit" in current && current.headCommit === candidate.headCommit;
    if (atHead && current.reason === "checks_stuck") {
      return;
    }
    if (!atHead || current.reason !== "checks_pending") {
      await params.store.setAutoMergeWait(candidate.card.id, {
        pullRequestUrl: candidate.url,
        at: params.now(),
        wait: { reason: "checks_pending", headCommit: candidate.headCommit },
      });
      return;
    }
    if (params.now() - current.since >= CHECKS_STUCK_MS) {
      await wait(candidate, { reason: "checks_stuck", headCommit: candidate.headCommit });
    }
  };
  /**
   * A `mergeAccepted` PR's failed checks: once every workflow run at the head
   * completed, each failed run's failed jobs are re-run, once per head (GitHub
   * refuses a re-run while its run is in progress). A failure after that, or
   * one with no failed workflow run, is passed over with the checks named.
   */
  const checksFailed = async (
    candidate: AutoMergeCandidate,
    token: string,
    repo: string,
    failed: readonly FailedCheck[],
  ) => {
    const named = failed.length ? namedChecks(failed) : "see the PR's checks";
    if (candidate.checksRerunHead === candidate.headCommit) {
      await wait(
        candidate,
        { reason: "checks_failed" },
        `Failed again after one re-run: ${named}.`,
      );
      return;
    }
    const runs = await readWorkflowRuns(params.github, token, repo, candidate.headCommit);
    if (runs.some((run) => !run.completed)) {
      await checksPending(candidate);
      return;
    }
    const rerun = runs.filter((run) => run.failed);
    if (rerun.length === 0) {
      await wait(candidate, { reason: "checks_failed" }, `Failed: ${named}.`);
      return;
    }
    try {
      for (const run of rerun) {
        await githubApi(
          params.github,
          token,
          "POST",
          `/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`,
        );
      }
    } catch (error) {
      await wait(
        candidate,
        { reason: "checks_failed" },
        `Failed: ${named}. Workboard could not re-run them: ${formatErrorMessage(error)}`,
      );
      return;
    }
    await wait(
      candidate,
      { reason: "checks_rerun", headCommit: candidate.headCommit },
      `Re-ran: ${named}.`,
      candidate.headCommit,
    );
  };
  /**
   * Holds the PR for the operator's approval, with one notice per head, and
   * asks while the hold has no answer and no question of this process is
   * open, so a question a Gateway restart lost is asked again. The hold is
   * read from the card again, since an answer can land after this pass read
   * the cards. True while the question is open.
   */
  const holdForApproval = async (candidate: AutoMergeCandidate, refused: RefusedChecks) => {
    const current = billingHold(await params.store.get(candidate.card.id), candidate.headCommit);
    if (!current) {
      await wait(
        candidate,
        { reason: "checks_billing", headCommit: candidate.headCommit },
        refused.pull
          ? "Every failed check is a job GitHub did not start."
          : "This PR's checks passed; the base branch's checks were refused.",
      );
    } else if (current.answer) {
      return false;
    }
    const { approveMerge } = params;
    const key = `${candidate.card.id}:${candidate.headCommit}`;
    if (approveMerge && !openQuestions.has(key)) {
      openQuestions.add(key);
      void settleMergeApproval({ ...params, approveMerge, candidate, refused })
        .catch((error: unknown) =>
          params.warn(
            `workboard merge approval failed for ${candidate.card.id}: ${formatErrorMessage(error)}`,
          ),
        )
        .finally(() => openQuestions.delete(key));
    }
    return true;
  };
  for (const [repo, { token, queue }] of byRepo) {
    const head = queue.slice(0, MAX_CANDIDATES_PER_REPO);
    try {
      const { baseChecks, pulls } = await readQueue(
        params.github,
        token,
        repo,
        head.map((candidate) => candidate.number),
      );
      if (baseChecks?.kind === "failed") {
        // The oldest candidate carries the halt notice; the others wait behind it.
        const [first] = head;
        if (first) {
          await wait(first, { reason: "base_red" });
        }
        continue;
      }
      // A base branch red only from jobs GitHub refused for billing does not halt the queue,
      // but nothing merges without the operator's approval while the budget is spent.
      if (baseChecks?.kind !== "success" && baseChecks?.kind !== "refused") {
        continue;
      }
      for (const [index, candidate] of head.entries()) {
        const pull = pulls[index] ?? {};
        if (pull.state !== "OPEN") {
          continue;
        }
        if (pull.headCommit !== candidate.headCommit) {
          await wait(candidate, { reason: "head_moved" });
          continue;
        }
        // The PR state sync reopens it once per publish for a round that merges the base.
        if (candidate.mergeAccepted && pull.mergeable === "CONFLICTING") {
          if (candidate.conflictReworked) {
            await wait(candidate, { reason: "conflict" });
          }
          continue;
        }
        // Marking it ready can start more checks, so it merges on a later pass.
        if (candidate.mergeAccepted && pull.isDraft) {
          if (!pull.id) {
            throw new Error(`GitHub did not name draft #${candidate.number}'s node id`);
          }
          await markReadyForReview(params.github, token, pull.id);
          break;
        }
        if (pull.checks?.kind === "failed") {
          if (candidate.wait?.reason !== "checks_failed") {
            await (candidate.mergeAccepted
              ? checksFailed(candidate, token, repo, pull.checks.checks)
              : wait(candidate, { reason: "checks_failed" }));
          }
          continue;
        }
        if (pull.checks === undefined) {
          await wait(candidate, { reason: "checks_missing" });
          continue;
        }
        if (candidate.heldPaths.length) {
          // The accepted head was read before and still held: no read, no new notice.
          if (
            candidate.wait?.reason === "held_path" &&
            candidate.wait.headCommit === candidate.headCommit
          ) {
            continue;
          }
          const held = await readHeldPaths(
            params.github,
            token,
            repo,
            candidate,
            pull.changedFiles,
          );
          if (held.kind === "unknown") {
            params.warn(
              `workboard auto-merge holds ${candidate.card.id}: ${held.detail}; the next pass reads the PR's files again`,
            );
            continue;
          }
          if (held.kind === "held") {
            await wait(candidate, {
              reason: "held_path",
              headCommit: candidate.headCommit,
              paths: held.paths,
            });
            continue;
          }
        }
        if (pull.checks.kind === "pending") {
          await checksPending(candidate);
          break;
        }
        if (pull.mergeable !== "MERGEABLE") {
          break;
        }
        const refused = {
          pull: pull.checks.kind === "refused",
          base: baseChecks.kind === "refused",
        };
        if (refused.pull || refused.base) {
          // While the base branch is refused, one PR at a time asks the operator.
          if ((await holdForApproval(candidate, refused)) && refused.base) {
            break;
          }
          continue;
        }
        const merged = await githubApi(
          params.github,
          token,
          "PUT",
          `/repos/${repo}/pulls/${candidate.number}/merge`,
          { merge_method: "merge", sha: candidate.headCommit },
        );
        const mergeCommit = isRecord(merged) ? merged.sha : undefined;
        if (typeof mergeCommit !== "string" || !mergeCommit) {
          // The PR state sync records this merge from GitHub's side on its next read.
          throw new Error(`GitHub merged #${candidate.number} without naming its merge commit`);
        }
        const mergedAt = params.now();
        await params.store.recordMerge(candidate.card.id, {
          pullRequestUrl: candidate.url,
          mergedAt,
          mergeCommit,
          notice: candidate.mergeAccepted
            ? `**Auto-merged** as ${mergeCommit.slice(0, 7)}: the round was accepted, the PR's checks passed, and the board merges accepted rounds. The regression watch follows it for 7 days.`
            : `**Auto-merged** at rung c as ${mergeCommit.slice(0, 7)}: the agent accepted the round and the PR's checks passed. The regression watch follows it for 7 days.`,
          autoMerged: true,
        });
        break;
      }
    } catch (error) {
      params.warn(`workboard auto-merge failed for ${repo}: ${formatErrorMessage(error)}`);
    }
  }
}

/** What the operator is asked about one held merge, and their answer. */
export type MergeApproval = (request: {
  title: string;
  description: string;
}) => Promise<"approved" | "denied" | "expired">;

/**
 * Asks the operator through a Gateway plugin approval, which reaches the
 * approval clients (the OpenClaw apps and the Control UI) and the channels
 * `approvals.plugin` forwards to, and waits for the answer.
 */
export function gatewayMergeApproval(gateway: WorkboardNodeTicketRuntime): MergeApproval {
  return async ({ title, description }) => {
    const reply = await gateway.request(
      "plugin.approval.request",
      {
        pluginId: "workboard",
        title,
        description,
        severity: "warning",
        allowedDecisions: ["allow-once", "deny"],
        timeoutMs: MERGE_APPROVAL_TIMEOUT_MS,
      },
      { scopes: ["operator.approvals"], timeoutMs: MERGE_APPROVAL_TIMEOUT_MS + 60_000 },
    );
    const decision = isRecord(reply) ? reply.decision : undefined;
    return decision === "allow-once" ? "approved" : decision === "deny" ? "denied" : "expired";
  };
}

/** Whose checks GitHub refused for billing: the PR's own, the base branch head's, or both. */
type RefusedChecks = { pull: boolean; base: boolean };

/** The merge approvals this process is waiting on, by card and head. */
const openQuestions = new Set<string>();

/** The card's billing hold on its open PR at `headCommit`, if it still holds it. */
function billingHold(card: WorkboardCard | undefined, headCommit: string) {
  const handoff = card ? nodeTicketTarget(card)?.worktree?.handoff : undefined;
  const pullRequest = handoff?.phase === "published" ? handoff.pullRequest : undefined;
  const wait = pullRequest?.state === "open" ? pullRequest.autoMergeWait : undefined;
  return wait?.reason === "checks_billing" && wait.headCommit === headCommit ? wait : undefined;
}

/**
 * The operator's answer to a merge held while GitHub refused checks for
 * billing: an approval merges it through {@link mergeHeldPullRequest}, and a
 * refused merge leaves it held with a comment, to be asked again. A denial or
 * no answer is recorded on the hold, so its head is not asked again. The card
 * is read first, so a hold answered or released since is not asked about.
 */
async function settleMergeApproval(params: {
  store: Pick<WorkboardStore, "get" | "recordMerge" | "addComment" | "setAutoMergeWait">;
  github: WorkboardGitHubAccess;
  approveMerge: MergeApproval;
  candidate: AutoMergeCandidate;
  refused: RefusedChecks;
  now: () => number;
}): Promise<void> {
  const { candidate, refused } = params;
  const hold = billingHold(await params.store.get(candidate.card.id), candidate.headCommit);
  if (!hold || hold.answer) {
    return;
  }
  const title = candidate.card.title.replace(/\s+/gu, " ").trim();
  const whose = refused.pull ? "the PR's checks" : "the base branch's checks";
  const decision = await params.approveMerge({
    title: `Merge ${candidate.repo}#${candidate.number} without CI?`.slice(0, 80),
    description: `${title.slice(0, 200)}: GitHub refused to run ${whose} because the Actions budget is spent. Approve to merge ${candidate.url} at ${candidate.headCommit.slice(0, 7)} without CI; deny to leave it open.`,
  });
  if (decision === "approved") {
    const result = await mergeHeldPullRequest({
      store: params.store,
      github: params.github,
      cardId: candidate.card.id,
      headCommit: candidate.headCommit,
      now: params.now,
    });
    if (!result.merged) {
      await params.store.addComment(candidate.card.id, {
        body: `**Auto-merge waits:** the operator approved the merge without CI, but it was not merged: ${result.reason}`,
      });
    }
    return;
  }
  if (!billingHold(await params.store.get(candidate.card.id), candidate.headCommit)) {
    return;
  }
  const release = refused.base
    ? "or wait until the base branch's checks run again once the Actions budget allows; re-running this PR's checks does not release it."
    : "or re-run its checks once the Actions budget allows.";
  await params.store.setAutoMergeWait(candidate.card.id, {
    pullRequestUrl: candidate.url,
    at: params.now(),
    wait: { reason: "checks_billing", headCommit: candidate.headCommit, answer: decision },
    notice: `**Auto-merge waits:** ${
      decision === "denied"
        ? "the operator denied the merge without CI."
        : "the operator did not answer the merge approval in time."
    } It stays open for the operator: merge it on GitHub, ${release}`,
  });
}

/**
 * Why a billing hold may not merge now, read again the way the queue reads
 * it: the PR's checks and the base branch's must each have passed or be red
 * only from jobs GitHub refused for billing, with nothing still running.
 */
function billingMergeRefusal(
  base: CommitChecks | undefined,
  pull: CommitChecks | undefined,
): string | undefined {
  for (const [whose, checks] of [
    ["the PR's", pull],
    ["the base branch's", base],
  ] as const) {
    switch (checks?.kind) {
      case "success":
      case "refused":
        continue;
      case "failed":
        return `${whose} checks failed for real since the hold${checks.checks.length ? ` (${namedChecks(checks.checks)})` : ""}.`;
      case "pending":
        return `${whose} checks are running again since the hold; Workboard reads them again once they finish.`;
      default:
        return `GitHub reports no checks for ${whose} head.`;
    }
  }
  return undefined;
}

/** The outcome of the operator's approval of a held PR; a refusal leaves the hold in place. */
export type HeldMergeResult =
  | { merged: true; mergeCommit?: string }
  | { merged: false; reason: string };

/**
 * Merges a PR the auto-merge held for touching a held path, or for checks
 * GitHub refused for billing, on the operator's approval, the way the
 * auto-merge merges: the merge names the head the hold was read at, so a push
 * since makes GitHub refuse it. The card is read again here, at the point of
 * effect: it must still hold this PR open at that head, and a billing hold's
 * checks are read again like the queue reads them. The merge is recorded as
 * the operator's, like one on GitHub.
 */
export async function mergeHeldPullRequest(params: {
  store: Pick<WorkboardStore, "get" | "recordMerge">;
  github: WorkboardGitHubAccess;
  cardId: string;
  headCommit: string;
  now: () => number;
}): Promise<HeldMergeResult> {
  const card = await params.store.get(params.cardId);
  const target = card ? nodeTicketTarget(card) : undefined;
  const handoff = target?.worktree?.handoff;
  if (!target || handoff?.phase !== "published" || !handoff.pullRequest) {
    return { merged: false, reason: "the card has no published PR." };
  }
  const { pullRequest } = handoff;
  if (pullRequest.state !== "open") {
    return {
      merged: false,
      reason: `the PR is ${pullRequest.state}, so there is nothing to merge.`,
    };
  }
  const wait = pullRequest.autoMergeWait;
  if (wait?.reason !== "held_path" && wait?.reason !== "checks_billing") {
    return { merged: false, reason: "Workboard no longer holds this PR for the operator's merge." };
  }
  if (wait.headCommit !== params.headCommit || handoff.headCommit !== params.headCommit) {
    return {
      merged: false,
      reason:
        "the PR's head changed since this post. The hold stays in place: use the newest hold post in this thread, or merge it on GitHub.",
    };
  }
  const match = GITHUB_PULL_URL_PATTERN.exec(handoff.pullRequestUrl);
  if (!match?.[1] || !match[2]) {
    return { merged: false, reason: `${handoff.pullRequestUrl} is not a GitHub PR.` };
  }
  let mergeCommit: unknown;
  try {
    const { repo, token } = await githubRepo(params.github, target.hostRepoPath);
    // A re-pointed origin must not merge in another repository.
    if (match[1].toLowerCase() !== repo.toLowerCase()) {
      return {
        merged: false,
        reason: `the host clone's origin is ${repo} now, not the PR's repository. The hold stays in place; merge it on GitHub.`,
      };
    }
    if (wait.reason === "checks_billing") {
      const { baseChecks, pulls } = await readQueue(params.github, token, repo, [Number(match[2])]);
      const refusal = billingMergeRefusal(baseChecks, pulls[0]?.checks);
      if (refusal) {
        return { merged: false, reason: `${refusal} The PR stays open for the operator.` };
      }
    }
    const merged = await githubApi(
      params.github,
      token,
      "PUT",
      `/repos/${repo}/pulls/${match[2]}/merge`,
      { merge_method: "merge", sha: params.headCommit },
    );
    mergeCommit = isRecord(merged) ? merged.sha : undefined;
  } catch (error) {
    return {
      merged: false,
      reason: `the merge failed (${formatErrorMessage(error)}). The hold stays in place; check the PR on GitHub, then press again or merge it there.`,
    };
  }
  if (typeof mergeCommit !== "string" || !mergeCommit) {
    // The PR state sync records this merge from GitHub's side on its next read.
    return { merged: true };
  }
  await params.store.recordMerge(params.cardId, {
    pullRequestUrl: handoff.pullRequestUrl,
    mergedAt: params.now(),
    mergeCommit,
    notice: `**Merged** the held PR as ${mergeCommit.slice(0, 7)} on the operator's approval. The regression watch follows it for 7 days.`,
    autoMerged: false,
  });
  return { merged: true, mergeCommit };
}

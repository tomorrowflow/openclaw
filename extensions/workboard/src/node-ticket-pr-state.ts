import type { WorkboardCard, WorkboardPullRequestState } from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { gatewayMergeApproval, runAutoMergeQueue } from "./node-ticket-auto-merge.js";
import {
  GITHUB_PULL_URL_PATTERN,
  githubApi,
  githubGitEnv,
  githubRemote,
  githubRepo,
  type WorkboardGitHubAccess,
} from "./node-ticket-publish.js";
import { watchMergeRegressions } from "./node-ticket-regressions.js";
import { hostGit, nodeTicketTarget, type WorkboardNodeTicketRuntime } from "./node-ticket.js";
import type { WorkboardStore } from "./store.js";

export const PULL_REQUEST_SYNC_INTERVAL_MS = 10 * 60_000;
const PULLS_PER_PAGE = 100;
// Bounds a backfill of old PRs; a PR beyond it keeps its last known state.
const MAX_PAGES_PER_REPO = 10;

type TrackedPullRequest = {
  card: WorkboardCard;
  worktreePath: string;
  hostRepoPath: string;
  url: string;
  repo: string;
  number: number;
  headCommit: string;
  /** A conflict already reopened this publish; its files are not read again. */
  conflictReopened: boolean;
};

/** A published PR whose state can still change: not yet seen merged or closed. */
function trackedPullRequest(card: WorkboardCard): TrackedPullRequest | undefined {
  const target = nodeTicketTarget(card);
  const worktree = target?.worktree;
  const handoff = worktree?.handoff;
  const state = handoff?.phase === "published" ? handoff.pullRequest?.state : undefined;
  if (
    !target ||
    !worktree ||
    handoff?.phase !== "published" ||
    card.metadata?.archivedAt ||
    state === "merged" ||
    state === "closed"
  ) {
    return undefined;
  }
  const match = GITHUB_PULL_URL_PATTERN.exec(handoff.pullRequestUrl);
  return match?.[1] && match[2]
    ? {
        card,
        worktreePath: worktree.path,
        hostRepoPath: target.hostRepoPath,
        url: handoff.pullRequestUrl,
        repo: match[1].toLowerCase(),
        number: Number(match[2]),
        headCommit: handoff.headCommit,
        conflictReopened: handoff.conflictReworkAt !== undefined,
      }
    : undefined;
}

// Map.groupBy needs the ES2024 lib, which the extensions typecheck does not load.
function groupBy<K, T>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) {
      group.push(item);
    } else {
      groups.set(key(item), [item]);
    }
  }
  return groups;
}

// GraphQL, not the REST list: a REST page carries every PR body, and 100 of
// them outgrow the 1 MiB response cap on a busy repository.
const PULL_STATES_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: ${PULLS_PER_PAGE}, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number state isDraft mergeable baseRefName mergedAt mergeCommit { oid } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

function pullRequestState(pull: Record<string, unknown>): WorkboardPullRequestState | undefined {
  switch (pull.state) {
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    case "OPEN":
      return pull.isDraft === true ? "draft" : "open";
    default:
      return undefined;
  }
}

type PullRequestRead = {
  state: WorkboardPullRequestState;
  mergedAt?: number;
  mergeCommit?: string;
};

/** When a merged PR merged and the commit it put on its base branch, for the regression watch. */
function mergeFacts(pull: Record<string, unknown>): Omit<PullRequestRead, "state"> {
  const mergedAt = typeof pull.mergedAt === "string" ? Date.parse(pull.mergedAt) : Number.NaN;
  const oid = isRecord(pull.mergeCommit) ? pull.mergeCommit.oid : undefined;
  return pull.state === "MERGED" && Number.isFinite(mergedAt) && typeof oid === "string"
    ? { mergedAt, mergeCommit: oid }
    : {};
}

/** One page of the repository's PRs, newest update first; GraphQL errors arrive with a 200. */
async function pullStatesPage(
  github: WorkboardGitHubAccess,
  token: string,
  repo: string,
  after: string | undefined,
): Promise<{ pulls: unknown[]; next?: string }> {
  const [owner, name] = repo.split("/");
  const reply = await githubApi(github, token, "POST", "/graphql", {
    query: PULL_STATES_QUERY,
    variables: { owner, name, after: after ?? null },
  });
  const errors = isRecord(reply) && Array.isArray(reply.errors) ? reply.errors : [];
  if (errors.length > 0) {
    throw new Error(`GitHub GraphQL: ${JSON.stringify(errors[0]).slice(0, 300)}`);
  }
  const connection =
    isRecord(reply) && isRecord(reply.data) && isRecord(reply.data.repository)
      ? reply.data.repository.pullRequests
      : undefined;
  const pageInfo = isRecord(connection) ? connection.pageInfo : undefined;
  return {
    pulls: isRecord(connection) && Array.isArray(connection.nodes) ? connection.nodes : [],
    ...(isRecord(pageInfo) &&
    pageInfo.hasNextPage === true &&
    typeof pageInfo.endCursor === "string"
      ? { next: pageInfo.endCursor }
      : {}),
  };
}

/**
 * The files that conflict when `headCommit` merges into the base branch: the
 * base is fetched into the host clone, which holds the published head, and
 * `git merge-tree` names them. Undefined when git cannot tell, so the
 * conflict comment names none.
 */
async function conflictingFiles(params: {
  github: WorkboardGitHubAccess;
  token: string;
  repo: string;
  hostRepoPath: string;
  baseRefName: string;
  headCommit: string;
}): Promise<string[] | undefined> {
  const base = `refs/remotes/origin/${params.baseRefName}`;
  const fetched = await hostGit(
    params.hostRepoPath,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      githubRemote(params.github, params.repo),
      `+refs/heads/${params.baseRefName}:${base}`,
    ],
    githubGitEnv(params.token),
  );
  if (fetched.code !== 0) {
    return undefined;
  }
  const merged = await hostGit(params.hostRepoPath, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    base,
    params.headCommit,
  ]);
  // Exit 1 is a merge with conflicts; the first line is the tree written.
  if (merged.code !== 1) {
    return undefined;
  }
  const files = merged.stdout
    .split("\n")
    .slice(1)
    .map((line) => line.trim());
  return [...new Set(files.filter(Boolean))];
}

/**
 * Reads the GitHub state of every published node ticket PR not yet seen
 * merged or closed, with one paged GraphQL query per repository, and records the
 * changed ones. A done ticket whose open PR conflicts with its base is reopened
 * for a rework round that merges the base, with the conflicting files named
 * when git can tell. Repositories and tokens come from
 * the host clones' origins, as for the publish. A failure leaves the last known
 * state and warns.
 */
export async function syncPullRequestStates(params: {
  store: WorkboardStore;
  github: WorkboardGitHubAccess;
  cards: readonly WorkboardCard[];
  now: () => number;
  warn: (message: string) => void;
}): Promise<void> {
  const byHost = groupBy(
    params.cards.flatMap((card) => trackedPullRequest(card) ?? []),
    (item) => item.hostRepoPath,
  );
  const byRepo = new Map<string, { token: string; items: TrackedPullRequest[] }>();
  for (const [hostRepoPath, items] of byHost) {
    try {
      const { repo, token } = await githubRepo(params.github, hostRepoPath);
      // A re-pointed origin must not read another repo's PR with the same number.
      const matching = items.filter((item) => item.repo === repo.toLowerCase());
      const entry = byRepo.get(repo) ?? { token, items: [] };
      entry.items.push(...matching);
      byRepo.set(repo, entry);
    } catch (error) {
      params.warn(`workboard PR state sync skipped ${hostRepoPath}: ${formatErrorMessage(error)}`);
    }
  }
  for (const [repo, { token, items }] of byRepo) {
    const wanted = groupBy(items, (item) => item.number);
    const found = new Map<number, PullRequestRead>();
    const conflicting = new Map<number, string | undefined>();
    try {
      let after: string | undefined;
      for (let page = 1; page <= MAX_PAGES_PER_REPO && found.size < wanted.size; page += 1) {
        const { pulls, next } = await pullStatesPage(params.github, token, repo, after);
        for (const pull of pulls) {
          if (!isRecord(pull) || typeof pull.number !== "number" || !wanted.has(pull.number)) {
            continue;
          }
          const state = pullRequestState(pull);
          if (state) {
            found.set(pull.number, { state, ...mergeFacts(pull) });
          }
          // GitHub computes mergeability lazily: UNKNOWN now resolves by a later sync.
          if (pull.state === "OPEN" && pull.mergeable === "CONFLICTING") {
            conflicting.set(
              pull.number,
              typeof pull.baseRefName === "string" ? pull.baseRefName : undefined,
            );
          }
        }
        if (!next) {
          break;
        }
        after = next;
      }
    } catch (error) {
      params.warn(`workboard PR state sync failed for ${repo}: ${formatErrorMessage(error)}`);
    }
    const checkedAt = params.now();
    for (const [number, read] of found) {
      for (const item of wanted.get(number) ?? []) {
        await params.store.recordPullRequestState(item.card.id, {
          worktreePath: item.worktreePath,
          pullRequestUrl: item.url,
          ...read,
          checkedAt,
        });
      }
    }
    for (const [number, baseRefName] of conflicting) {
      for (const item of wanted.get(number) ?? []) {
        if (item.conflictReopened) {
          continue;
        }
        // Only a done card is reopened; naming the files of any other costs a fetch for nothing.
        const files =
          baseRefName && item.card.status === "done" && !item.card.metadata?.archivedAt
            ? await conflictingFiles({
                github: params.github,
                token,
                repo,
                hostRepoPath: item.hostRepoPath,
                baseRefName,
                headCommit: item.headCommit,
              })
            : undefined;
        await params.store.reopenConflictingPullRequest(item.card.id, {
          worktreePath: item.worktreePath,
          pullRequestUrl: item.url,
          now: checkedAt,
          ...(files?.length ? { files } : {}),
        });
      }
    }
  }
}

/**
 * Runs {@link syncPullRequestStates}, then {@link runAutoMergeQueue} and
 * {@link watchMergeRegressions}, at most once per interval from the handoff
 * pass, which already runs on card changes and every lifecycle sweep with the
 * plugin's scope for the token read. The first pass after the Gateway starts
 * runs it, so a merge made while the Gateway was down is recorded at once.
 */
export function createPullRequestStateSync(params: {
  store: WorkboardStore;
  github: WorkboardGitHubAccess;
  /** Asks the operator to approve a merge GitHub refused to run checks for. */
  runtime: WorkboardNodeTicketRuntime;
  now: () => number;
}) {
  const approveMerge = gatewayMergeApproval(params.runtime);
  let lastRunAt = Number.NEGATIVE_INFINITY;
  let running = false;
  return async (warn: (message: string) => void): Promise<void> => {
    if (running || params.now() - lastRunAt < PULL_REQUEST_SYNC_INTERVAL_MS) {
      return;
    }
    running = true;
    lastRunAt = params.now();
    try {
      await syncPullRequestStates({
        store: params.store,
        github: params.github,
        cards: await params.store.list(),
        now: params.now,
        warn,
      });
      // Re-read between steps: each one acts on what the previous one recorded.
      await runAutoMergeQueue({
        store: params.store,
        github: params.github,
        cards: await params.store.list(),
        boards: (await params.store.listBoards()).boards,
        approveMerge,
        now: params.now,
        warn,
      });
      await watchMergeRegressions({
        store: params.store,
        github: params.github,
        cards: await params.store.list(),
        now: params.now,
        warn,
      });
    } finally {
      running = false;
    }
  };
}

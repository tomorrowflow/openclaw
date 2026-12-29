import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import type {
  WorkboardCard,
  WorkboardClassRung,
  WorkboardExecutionTarget,
  WorkboardReviewDecision,
} from "@openclaw/workboard-contract";
import { expect, vi } from "vitest";
import { dispatchAndStartWorkboardCards } from "./dispatcher.js";
import type { WorkboardLifecycleSessionReader } from "./lifecycle-sessions.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import { createNodeTicketHandoffs } from "./node-ticket-handoff.js";
import type { BaseBranchCommit } from "./node-ticket-regressions.js";
import { nodeTicketTarget, type WorkboardNodeTicketRuntime } from "./node-ticket.js";
import type { PersistedWorkboardCard } from "./persistence-types.js";
import { type PublishedReviewRound, publishedRoundDecisions } from "./review-decisions.js";
import { REVIEW_READINESS_DEADLINE_MS } from "./review-readiness.js";
import { createWorkboardStartHolds, type WorkboardStartHold } from "./start-hold.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

export const BASE_COMMIT = "a".repeat(40);

/** A fixture card's review decisions, given as the published rounds they read back as. */
export function publishedRounds(
  rounds: PublishedReviewRound[],
  reworkRound = 0,
): WorkboardReviewDecision[] {
  return rounds.flatMap((round) => publishedRoundDecisions(round, reworkRound));
}
export const NODE_TARGET = {
  kind: "node-claude",
  nodeId: "mac-factory",
  repoPath: "/Users/factory/factory/repos/app",
  worktreesRoot: "/Users/factory/factory/worktrees",
  hostRepoPath: "/home/openclaw/repos/app",
  baseRef: "main",
  model: "anthropic/claude-sonnet-5-5",
} as const;

export function createNodeGateway(options: { failGit?: string; existingBranch?: string } = {}) {
  /** Whether the node is connected; a deploy that restarts it drops it for a few seconds. */
  const node = { connected: true };
  let runs = 0;
  const respond = vi.fn((method: string, params?: Record<string, unknown>): unknown => {
    if (method === "node.describe") {
      return { nodeId: params?.nodeId, connected: node.connected };
    }
    if (method === "node.invoke" && !node.connected) {
      throw new Error("node not connected");
    }
    if (method === "node.invoke") {
      const nodeParams = params?.params as { command?: string[] } | undefined;
      const argv = nodeParams?.command ?? [];
      if (argv.includes("--abbrev-ref")) {
        return options.existingBranch
          ? { payload: { success: true, stdout: `${options.existingBranch}\n` } }
          : { payload: { success: false, stdout: "", stderr: "fatal: not a git repository" } };
      }
      if (options.failGit && argv.includes(options.failGit)) {
        return { payload: { success: false, stdout: "", stderr: "fatal: branch exists" } };
      }
      return {
        payload: { success: true, stdout: argv.includes("rev-parse") ? `${BASE_COMMIT}\n` : "" },
      };
    }
    if (method === "sessions.create") {
      runs += 1;
      return sessionsCreateReply(params, `run-node-${runs}`);
    }
    throw new Error(`unexpected gateway method ${method}`);
  });
  // Typed Gateway replies are decided by the method; the fake answers each one the ticket path calls.
  const request: WorkboardNodeTicketRuntime["request"] = async <T>(
    method: string,
    params?: Record<string, unknown>,
  ) => respond(method, params) as T;
  return { respond, request, node };
}

function sessionsCreateReply(params: Record<string, unknown> | undefined, runId: string) {
  return {
    ok: true,
    key: params?.key,
    runId,
    runStarted: true,
    resolved: { modelProvider: "anthropic", model: "claude-sonnet-5-5" },
  };
}

/** Start holds kept in memory, in place of the plugin state the entry opens. */
export function memoryStartHolds() {
  const rows = new Map<string, WorkboardStartHold>();
  return createWorkboardStartHolds(() => ({
    register: async (key, value) => void rows.set(key, value),
    lookup: async (key) => rows.get(key),
    delete: async (key) => rows.delete(key),
  }));
}

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/**
 * Runs, in `cwd`, each `git log` and `git diff` a verifier brief names and
 * returns the files its diffs change, as the verifier on the node sees them.
 */
export function verifierRangeFiles(message: string, cwd: string): string[] {
  const commands = [...message.matchAll(/`git ((?:log|diff) [^`]+)`/g)].map(([, command]) =>
    command!.split(" "),
  );
  expect(commands.length).toBeGreaterThan(0);
  const files = new Set<string>();
  for (const args of commands) {
    const output = git(cwd, ...args, ...(args[0] === "diff" ? ["--name-only"] : []));
    if (args[0] === "diff") {
      for (const file of output.split("\n").filter(Boolean)) {
        files.add(file);
      }
    }
  }
  return [...files].toSorted();
}

/**
 * A host clone under `root` holding one commit on `main`, with the target and
 * imported head of a ticket whose branch has not left it.
 */
export function createHostRepo(root: string) {
  const hostRepo = path.join(root, "host-repo");
  spawnSync("git", ["init", "-q", "-b", "main", hostRepo]);
  git(hostRepo, "commit", "-q", "--allow-empty", "-m", "base");
  return {
    target: { ...NODE_TARGET, hostRepoPath: hostRepo },
    headCommit: git(hostRepo, "rev-parse", "HEAD"),
  };
}

/**
 * An origin, a node clone and a host clone of it, and a worktrees root under
 * `root`; the node side is reached only through {@link createLocalNodeGateway}.
 */
export function createNodeRepos(root: string) {
  const origin = path.join(root, "origin");
  const nodeRepo = path.join(root, "node-repo");
  const hostRepo = path.join(root, "host-repo");
  const worktreesRoot = path.join(root, "worktrees");
  mkdirSync(worktreesRoot, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main", origin]);
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  spawnSync("git", ["clone", "-q", origin, nodeRepo]);
  spawnSync("git", ["clone", "-q", origin, hostRepo]);
  // Tests point the host clone's origin at a github.com SSH URL; its fetches read the local origin.
  git(hostRepo, "config", "ssh.variant", "simple");
  git(hostRepo, "config", "core.sshCommand", `sh -c 'exec git-upload-pack "${origin}"'`);
  const { baseRef: _baseRef, ...target } = NODE_TARGET;
  return {
    origin,
    hostRepo,
    target: { ...target, repoPath: nodeRepo, worktreesRoot, hostRepoPath: hostRepo },
  };
}

/** Runs node commands against local paths, as a paired node would against its own disk. */
export function createLocalNodeGateway() {
  let runs = 0;
  const respond = vi.fn((method: string, params?: Record<string, unknown>): unknown => {
    const nodeParams = params?.params as
      | {
          command?: string[];
          cwd?: string;
          env?: Record<string, string>;
          path?: string;
          maxBytes?: number;
        }
      | undefined;
    if (method === "node.invoke" && params?.command === "system.run") {
      const [command = "", ...args] = nodeParams?.command ?? [];
      const result = spawnSync(command, args, {
        encoding: "utf8",
        cwd: nodeParams?.cwd,
        env: { ...process.env, ...nodeParams?.env },
      });
      return {
        payload: {
          success: result.status === 0,
          exitCode: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        },
      };
    }
    if (method === "node.invoke" && params?.command === "file.fetch") {
      const bytes = readFileSync(nodeParams?.path ?? "");
      // The node refuses a file over the caller's limit, as file.fetch does.
      if (nodeParams?.maxBytes !== undefined && bytes.byteLength > nodeParams.maxBytes) {
        return { payload: { ok: false, code: "FILE_TOO_LARGE" } };
      }
      return {
        payload: {
          ok: true,
          path: nodeParams?.path,
          size: bytes.byteLength,
          base64: bytes.toString("base64"),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      };
    }
    if (method === "sessions.create") {
      runs += 1;
      return sessionsCreateReply(params, `run-node-${runs}`);
    }
    throw new Error(`unexpected gateway method ${method}`);
  });
  const request: WorkboardNodeTicketRuntime["request"] = async <T>(
    method: string,
    params?: Record<string, unknown>,
  ) => respond(method, params) as T;
  return { respond, request };
}

export async function createNodeCard(
  store: WorkboardStore,
  target: WorkboardExecutionTarget = NODE_TARGET,
  labels: string[] = [],
) {
  return await store.create({
    title: "Fix the parser",
    status: "ready",
    agentId: "dev",
    labels,
    workspaceAccess: { unrestricted: true },
    metadata: { automation: { target } },
  });
}

/** Dispatches one node card through the real claim and launch path. */
export async function startNodeCard(
  store: WorkboardStore,
  nodeTickets: WorkboardNodeTicketRuntime = createNodeGateway(),
  target?: WorkboardExecutionTarget,
  labels?: string[],
) {
  const card = await createNodeCard(store, target, labels);
  const result = await dispatchAndStartWorkboardCards({
    store,
    subagent: { run: vi.fn() },
    nodeTickets,
    options: { now: card.updatedAt, maxStarts: 1 },
  });
  const started = result.started[0];
  if (!started) {
    throw new Error(result.startFailures[0]?.error ?? "node card did not start");
  }
  return { card, sessionKey: started.sessionKey, runId: started.runId };
}

/**
 * The session owner's view of a run that ended, which agent_end reads before it
 * settles the card: `done` on success, `failed` otherwise.
 */
export function endedSession(success = true) {
  return async (options: { sessionKey?: string }) => ({
    sessions: options.sessionKey
      ? [
          {
            key: options.sessionKey,
            status: success ? ("done" as const) : ("failed" as const),
            hasActiveRun: false,
            updatedAt: Date.now(),
          },
        ]
      : [],
    complete: true,
  });
}

/**
 * The session owner's view after a run ended without failing the session, as
 * after a watchdog abort whose retry turn finished: no active run, no outcome.
 * The same session feeds agent_end and the sweep.
 */
export function settledSession(key: string) {
  const session = { key, hasActiveRun: false, updatedAt: Date.now() };
  return { session, readSessions: async () => ({ sessions: [session], complete: true }) };
}

/** A GitHub API stand-in for the publish step; pushes go to the local `remote`. */
export function createFakeGitHub(remote: string) {
  const tokens = new Map<string, string>();
  const openPulls: string[] = [];
  // Title and body of an open PR by its URL; a PATCH replaces them.
  const pullTexts = new Map<string, { title: string; body: string }>();
  // Closed PRs on the branch, newest first, by their head commit.
  // `sha` is also the merge commit of a merged one; `mergedAt` defaults to now.
  const closedPulls: Array<{ html_url: string; sha: string; merged: boolean; mergedAt?: number }> =
    [];
  // The default branch's commits, newest first, for the regression watch.
  // `checkOutcomes` lists each of the commit's own checks as GitHub reports it;
  // null is a check run the token may not read, which GitHub reports as FORBIDDEN.
  const baseHistory: Array<BaseBranchCommit & { checkOutcomes?: Array<string | null> }> = [];
  // Each commit's Actions workflow run conclusions, by commit; null is a run
  // still in progress. A run's id is its 1-based position.
  const actionsRuns = new Map<string, Array<string | null>>();
  // The rung c merge queue's view: the base branch head's checks, and each open
  // PR's head, checks, and changed files. `pullChangedFiles` overrides the count
  // GraphQL reports, to show a list shorter than the PR; `failFiles` fails the list.
  const queue = {
    baseChecks: "SUCCESS" as string | undefined,
    baseHead: "b".repeat(40),
    pullHeads: new Map<string, string>(),
    pullChecks: new Map<string, string>(),
    pullFiles: new Map<string, Array<{ filename: string; previous_filename?: string }>>(),
    pullChangedFiles: new Map<string, number>(),
    failFiles: false,
    // Each commit's check runs beside the passed ones, named in notices: failed
    // unless `conclusion` says otherwise (null is still running). A `billing`
    // run carries GitHub's refusal annotation, and ran `steps` (default 0 for
    // it, else 3). A run's `app` defaults to github-actions. `statuses` are
    // each commit's commit statuses.
    failedChecks: new Map<
      string,
      Array<{
        id: number;
        name: string;
        billing?: true;
        steps?: number;
        conclusion?: string | null;
        app?: string;
      }>
    >(),
    statuses: new Map<string, Array<{ context: string; state: string }>>(),
    failRerun: false,
  };
  const merges: Array<{ url: string; sha: string }> = [];
  /** A commit's rollup checks as GitHub's GraphQL lists them. */
  const contextsOf = (commit: string) => {
    const nodes = [
      ...(queue.failedChecks.get(commit) ?? []).map(
        ({ id, name, billing, steps, conclusion = "failure", app = "github-actions" }) => ({
          name,
          status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
          conclusion: conclusion?.toUpperCase() ?? null,
          detailsUrl: `https://github.com/acme/app/runs/${id}`,
          checkSuite: { app: { slug: app } },
          annotations: {
            nodes: [
              {
                message: billing
                  ? "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings"
                  : "Process completed with exit code 1.",
              },
            ],
          },
          steps: { totalCount: steps ?? (billing ? 0 : 3) },
        }),
      ),
      ...(queue.statuses.get(commit) ?? []).map(({ context, state }) => ({ context, state })),
    ];
    return { totalCount: nodes.length, nodes };
  };
  const rejectCreate: { value?: { message: string; errors: Array<{ message: string }> } } = {};
  // Open PRs still in draft; the GraphQL ready mutation removes one by its node id.
  const draftPulls = new Set<string>();
  // Open PRs GitHub reports as conflicting with their base.
  const conflictingPulls = new Set<string>();
  const failComments = { value: false };
  const failPullEdits = { value: false };
  const failReady = { value: false };
  const failPullList = { value: false };
  const requests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ method, url, auth: headers.get("authorization") ?? undefined, body });
    if (url.endsWith("/comments") && failComments.value) {
      return new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 });
    }
    if (url.endsWith("/graphql") && String(body?.query).includes("pullRequests(")) {
      // GitHub's GraphQL reports a rate limit as errors on a 200.
      if (failPullList.value) {
        return new Response(
          JSON.stringify({
            errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
          }),
          { status: 200 },
        );
      }
      const all = [
        ...openPulls.map((html_url) => ({
          number: Number(html_url.split("/").at(-1)),
          state: "OPEN",
          isDraft: draftPulls.has(html_url),
          mergeable: conflictingPulls.has(html_url) ? "CONFLICTING" : "MERGEABLE",
          baseRefName: "main",
        })),
        ...closedPulls.map(({ html_url, merged, sha, mergedAt }) => ({
          number: Number(html_url.split("/").at(-1)),
          state: merged ? "MERGED" : "CLOSED",
          isDraft: false,
          mergedAt: merged ? new Date(mergedAt ?? Date.now()).toISOString() : null,
          mergeCommit: merged ? { oid: sha } : null,
        })),
      ];
      const first = Number(/first: (\d+)/.exec(String(body.query))?.[1] ?? 100);
      const start = Number(body.variables?.after ?? 0);
      const end = start + first;
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                nodes: all.slice(start, end),
                pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
              },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/graphql") && String(body?.query).includes("pullRequest(number")) {
      const rollup = (commit: string, state: string | undefined) =>
        state ? { state, contexts: contextsOf(commit) } : null;
      const repository: Record<string, unknown> = {
        defaultBranchRef: {
          target: { statusCheckRollup: rollup(queue.baseHead, queue.baseChecks) },
        },
      };
      for (const [, alias, number] of String(body.query).matchAll(
        /(p\d+): pullRequest\(number: (\d+)\)/g,
      )) {
        const html_url = openPulls.find((open) => open.endsWith(`/pull/${number}`));
        const checks = html_url ? queue.pullChecks.get(html_url) : undefined;
        const head = html_url ? (queue.pullHeads.get(html_url) ?? "") : "";
        repository[alias!] = html_url
          ? {
              id: `PR_${html_url}`,
              isDraft: draftPulls.has(html_url),
              state: "OPEN",
              mergeable: conflictingPulls.has(html_url) ? "CONFLICTING" : "MERGEABLE",
              headRefOid: head,
              changedFiles:
                queue.pullChangedFiles.get(html_url) ??
                (queue.pullFiles.get(html_url) ?? []).length,
              commits: {
                nodes: [{ commit: { statusCheckRollup: rollup(head, checks) } }],
              },
            }
          : { state: "MERGED" };
      }
      return new Response(JSON.stringify({ data: { repository } }), { status: 200 });
    }
    const files = /\/pulls\/(\d+)\/files\?per_page=(\d+)&page=(\d+)$/.exec(url);
    if (files) {
      if (queue.failFiles) {
        return new Response(JSON.stringify({ message: "Server Error" }), { status: 500 });
      }
      const html_url = openPulls.find((open) => open.endsWith(`/pull/${files[1]}`));
      const perPage = Number(files[2]);
      const start = (Number(files[3]) - 1) * perPage;
      const all = html_url ? (queue.pullFiles.get(html_url) ?? []) : [];
      return new Response(JSON.stringify(all.slice(start, start + perPage)), { status: 200 });
    }
    const merge = /\/pulls\/(\d+)\/merge$/.exec(url)?.[1];
    if (merge && method === "PUT") {
      const html_url = openPulls.find((open) => open.endsWith(`/pull/${merge}`));
      if (html_url && draftPulls.has(html_url)) {
        return new Response(JSON.stringify({ message: "Pull Request is still a draft" }), {
          status: 405,
        });
      }
      if (!html_url || body?.sha !== queue.pullHeads.get(html_url)) {
        return new Response(JSON.stringify({ message: "Head branch was modified" }), {
          status: 409,
        });
      }
      const sha = `merge-${merge}`.padEnd(40, "0");
      openPulls.splice(openPulls.indexOf(html_url), 1);
      closedPulls.unshift({ html_url, sha, merged: true });
      merges.push({ url: html_url, sha });
      // The merge commit's checks start pending.
      queue.baseChecks = "PENDING";
      return new Response(JSON.stringify({ sha, merged: true }), { status: 200 });
    }
    if (url.endsWith("/graphql") && String(body?.query).includes("defaultBranchRef")) {
      const nodes = baseHistory.map(({ oid, message, checks, parentChecks, checkOutcomes }) => ({
        oid,
        message,
        statusCheckRollup: checks
          ? {
              state: checks,
              ...(checkOutcomes
                ? {
                    contexts: {
                      nodes: checkOutcomes.map((conclusion) => conclusion && { conclusion }),
                    },
                  }
                : queue.failedChecks.has(oid)
                  ? {
                      contexts: {
                        nodes: contextsOf(oid).nodes.map((node) =>
                          "context" in node
                            ? { state: node.state }
                            : { conclusion: node.conclusion },
                        ),
                      },
                    }
                  : {}),
            }
          : null,
        parents: { nodes: [{ statusCheckRollup: parentChecks ? { state: parentChecks } : null }] },
      }));
      const forbidden = baseHistory.flatMap(({ checkOutcomes }, commit) =>
        (checkOutcomes ?? []).flatMap((outcome, check) =>
          outcome === null
            ? [
                {
                  type: "FORBIDDEN",
                  path: [
                    "repository",
                    "defaultBranchRef",
                    "target",
                    "history",
                    "nodes",
                    commit,
                    "statusCheckRollup",
                    "contexts",
                    "nodes",
                    check,
                  ],
                  message: "Resource not accessible by personal access token",
                },
              ]
            : [],
        ),
      );
      return new Response(
        JSON.stringify({
          ...(forbidden.length > 0 ? { errors: forbidden } : {}),
          data: {
            repository: {
              defaultBranchRef: {
                target: { history: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
              },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/graphql") && String(body?.query).includes("object(oid")) {
      const oid = String(body.variables?.oid);
      const checks = baseHistory.find((commit) => commit.oid === oid)?.checks;
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              object: {
                statusCheckRollup: checks ? { state: checks, contexts: contextsOf(oid) } : null,
              },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (/\/actions\/runs\/\d+\/rerun-failed-jobs$/.test(url) && method === "POST") {
      return queue.failRerun
        ? new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 })
        : new Response(JSON.stringify({}), { status: 201 });
    }
    const runsFor = /\/actions\/runs\?head_sha=([^&]+)/.exec(url)?.[1];
    if (runsFor) {
      const runs = (actionsRuns.get(runsFor) ?? []).map((conclusion, index) => ({
        id: index + 1,
        status: conclusion ? "completed" : "in_progress",
        conclusion,
      }));
      return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs }), {
        status: 200,
      });
    }
    if (url.endsWith("/graphql")) {
      const ready = failReady.value
        ? undefined
        : openPulls.find((html_url) => `PR_${html_url}` === body?.variables?.id);
      if (ready) {
        draftPulls.delete(ready);
      }
      return new Response(
        JSON.stringify(
          ready
            ? { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }
            : { errors: [{ message: "Could not resolve to a node" }] },
        ),
        { status: 200 },
      );
    }
    const single = /\/pulls\/(\d+)$/.exec(url)?.[1];
    if (single && method === "PATCH" && failPullEdits.value) {
      return new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 });
    }
    if (single) {
      const html_url = openPulls.find((open) => open.endsWith(`/pull/${single}`));
      if (html_url && method === "PATCH") {
        pullTexts.set(html_url, body);
      }
      return new Response(
        JSON.stringify(
          html_url
            ? {
                html_url,
                state: "open",
                mergeable: !conflictingPulls.has(html_url),
                ...(queue.pullHeads.has(html_url)
                  ? { head: { sha: queue.pullHeads.get(html_url) } }
                  : {}),
                ...pullTexts.get(html_url),
              }
            : { state: "closed" },
        ),
        { status: 200 },
      );
    }
    if (url.endsWith("/pulls") && method === "POST" && rejectCreate.value) {
      return new Response(JSON.stringify(rejectCreate.value), { status: 422 });
    }
    const reply = url.includes("/pulls?state=closed")
      ? closedPulls.map(({ html_url, sha, merged }) => ({
          html_url,
          number: Number(html_url.split("/").at(-1)),
          merged_at: merged ? "2026-10-19T14:07:34Z" : null,
          head: { sha },
        }))
      : url.includes("/pulls?")
        ? openPulls.map((html_url) => ({
            html_url,
            number: Number(html_url.split("/").at(-1)),
            node_id: `PR_${html_url}`,
            draft: draftPulls.has(html_url),
            ...pullTexts.get(html_url),
          }))
        : method === "POST"
          ? { html_url: "https://github.com/acme/app/pull/7" }
          : { default_branch: "main" };
    return new Response(JSON.stringify(reply), { status: method === "POST" ? 201 : 200 });
  });
  return {
    tokens,
    openPulls,
    pullTexts,
    closedPulls,
    baseHistory,
    actionsRuns,
    queue,
    merges,
    rejectCreate,
    draftPulls,
    conflictingPulls,
    failComments,
    failPullEdits,
    failReady,
    failPullList,
    requests,
    access: {
      token: (repo: string) => tokens.get(repo),
      fetch: fetchImpl as unknown as typeof fetch,
      remoteUrl: () => remote,
    },
  };
}

const tempRoots: string[] = [];

/** A temp dir that `removeTempRoots`, called from the suite's `afterEach`, removes. */
export function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

export function removeTempRoots(): void {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
}

export function reportMessages(report: Record<string, unknown>) {
  return [
    {
      role: "assistant",
      content: `Done.\n\n\`\`\`workboard-report\n${JSON.stringify(report)}\n\`\`\``,
    },
  ];
}

export const doneReport = reportMessages({
  outcome: "done",
  summary: "Parser accepts empty input",
  proof: [{ command: "pytest", status: "passed" }],
});

/** A done report with the standards review a rung b or c brief asks for. */
export const reviewedDoneReport = reportMessages({
  outcome: "done",
  summary: "Parser accepts empty input",
  proof: [{ command: "pytest", status: "passed" }],
  review: { findings: 0, fixed: 0 },
});

export const questionsReport = reportMessages({
  outcome: "needs_input",
  summary: "Empty input handling is ambiguous",
  questions: ["Should empty input return [] or raise? Default: return []."],
});

/** A node ticket (rung a unless `labels` name a promoted class) whose imported round waits in review for the board automation's verdict. */
export async function importNodeRound(store: WorkboardStore, labels?: string[]) {
  const { card } = await startNodeCard(store, undefined, undefined, labels);
  const running = expectDefined(await store.get(card.id), "running card");
  const claim = expectDefined(running.metadata?.claim, "claim");
  const worktree = expectDefined(nodeTicketTarget(running)?.worktree, "worktree");
  await store.setNodeHandoff(
    card.id,
    {
      worktreePath: worktree.path,
      handoff: { phase: "imported", headCommit: "b".repeat(40), importedAt: Date.now() },
    },
    claim,
  );
  await store.releaseClaim(card.id, {
    ownerId: claim.ownerId,
    token: claim.token,
    status: "review",
  });
  return card;
}

/** The board automation's shadow verdict on the card's imported round, which an imported round waits for. */
export async function postVerdict(store: WorkboardStore, cardId: string, body = "Verdict: accept") {
  await store.addComment(cardId, { body }, undefined, "agent:dev");
}

/**
 * The operator deciding a round whose verification or verdict never came: only
 * allowed once the readiness deadline has passed.
 */
export async function moveDoneAfterReviewDeadline(store: WorkboardStore, cardId: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REVIEW_READINESS_DEADLINE_MS });
  try {
    return await store.move(cardId, "done", undefined);
  } finally {
    vi.useRealTimers();
  }
}

/** Starts a node card on local repos and lets it commit `files` in its worktree. */
export async function finishNodeTicket(params: {
  files?: Record<string, string>;
  uncommitted?: boolean;
  originCommits?: number;
  messages?: unknown[];
  onReview?: (card: WorkboardCard) => Promise<void>;
  readSessions?: WorkboardLifecycleSessionReader;
  now?: () => number;
  /** Launches the ticket as a `class:docs` card at this rung. */
  docsRung?: WorkboardClassRung["rung"];
  /** Runs in the node worktree before the session commits its files, such as pulling main. */
  beforeCommit?: (worktree: string, repos: ReturnType<typeof createNodeRepos>) => void;
  /** Runs while the session is running, such as an operator commenting on the card. */
  duringRound?: (store: WorkboardStore, cardId: string) => Promise<void>;
  /** Edits each card the store writes, such as a row an older Workboard recorded. */
  beforeCardWrite?: (key: string, value: PersistedWorkboardCard) => void;
}) {
  const root = tempRoot("workboard-handoff-");
  const repos = createNodeRepos(root);
  for (let index = 0; index < (params.originCommits ?? 0); index += 1) {
    git(repos.origin, "commit", "-q", "--allow-empty", "-m", `merged ${index}`);
  }
  const store = createWorkboardSqliteTestStore({ beforeCardWrite: params.beforeCardWrite });
  const gateway = createLocalNodeGateway();
  if (params.docsRung) {
    await store.upsertBoard({
      id: "default",
      orchestration: { classRungs: { docs: { rung: params.docsRung } } },
    });
  }
  const { card, sessionKey, runId } = await startNodeCard(
    store,
    gateway,
    repos.target,
    params.docsRung ? ["class:docs"] : undefined,
  );
  const worktree = path.join(repos.target.worktreesRoot, `wb-${card.id}`);
  await params.duringRound?.(store, card.id);
  params.beforeCommit?.(worktree, repos);
  const files = Object.entries(params.files ?? { "parser.py": "ok\n" });
  for (const [name, body] of files) {
    writeFileSync(path.join(worktree, name), body);
  }
  if (files.length > 0 && !params.uncommitted) {
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "fix parser");
  }
  await syncWorkboardAgentEnded({
    store,
    event: {
      runId,
      success: true,
      messages: params.messages ?? (params.docsRung ? reviewedDoneReport : doneReport),
    },
    context: { runId, sessionKey },
    readSessions: endedSession(),
  });
  const warn = vi.fn();
  const github = createFakeGitHub(repos.origin);
  const handoffs = createNodeTicketHandoffs({
    store,
    runtime: gateway,
    config: () => ({}),
    github: github.access,
    start: async (cardId, queue) =>
      await dispatchAndStartWorkboardCards({
        store,
        subagent: { run: vi.fn() },
        nodeTickets: gateway,
        options: { cardId, queue },
      }),
    ...(params.onReview ? { onReview: params.onReview } : {}),
    ...(params.readSessions ? { readSessions: params.readSessions } : {}),
    ...(params.now ? { now: params.now } : {}),
  });
  // The handoff sweep runs on every card change, so it fires while a start
  // that claimed the card still carries the previous worktree record.
  const sweepingNodes = {
    request: (async (method, requestParams) => {
      const argv = (requestParams?.params as { command?: string[] } | undefined)?.command ?? [];
      if (argv.includes("worktree") && argv.includes("add")) {
        await handoffs.resume(warn);
      }
      return await gateway.request(method, requestParams);
    }) satisfies typeof gateway.request,
  };
  /** Re-runs the blocked card as an operator does; `work` is the session's turn. */
  const rerunDone = async (work?: () => void) => {
    const ready = await store.move(card.id, "ready", undefined);
    const { started } = await dispatchAndStartWorkboardCards({
      store,
      subagent: { run: vi.fn() },
      nodeTickets: sweepingNodes,
      options: { now: ready.updatedAt, maxStarts: 1 },
    });
    expect(started[0]).toBeDefined();
    expect((await store.get(card.id))?.status).toBe("running");
    work?.();
    await syncWorkboardAgentEnded({
      store,
      event: { runId: started[0]?.runId, success: true, messages: doneReport },
      context: { runId: started[0]?.runId, sessionKey: started[0]?.sessionKey },
      readSessions: endedSession(),
    });
    await handoffs.resume(warn);
  };
  return {
    store,
    card,
    repos,
    worktree,
    handoffs,
    warn,
    gateway,
    github,
    rerunDone,
    sweepingNodes,
  };
}

/** Imports the ticket, points the host clone at a GitHub origin, and accepts the card. */
export async function acceptImportedTicket(
  params: { sourceUrl?: string; verdict?: string; messages?: unknown[] } = {},
) {
  const ticket = await finishNodeTicket({ messages: params.messages });
  await ticket.handoffs.resume(ticket.warn);
  if (params.sourceUrl) {
    await ticket.store.update(ticket.card.id, { sourceUrl: params.sourceUrl });
  }
  await postVerdict(ticket.store, ticket.card.id, params.verdict);
  git(ticket.repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  await ticket.store.move(ticket.card.id, "done", undefined);
  return ticket;
}

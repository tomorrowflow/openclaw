import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

/** A check that failed for real, named in notices. */
export type FailedCheck = { name: string; url?: string };

/**
 * A commit's combined checks, judged from each check in GitHub's status
 * rollup. `refused` is red only from Actions jobs GitHub never started because
 * the account's Actions budget is spent or its payment failed, which says
 * nothing about the code. Any other red, or a red whose checks GitHub did not
 * list whole, is `failed`; a check still running beside refused jobs is
 * `pending`.
 */
export type CommitChecks =
  | { kind: "success" }
  | { kind: "pending" }
  | { kind: "refused" }
  | { kind: "failed"; checks: FailedCheck[] };

// A rollup with more checks than this reads as a real red.
const CONTEXTS_PER_COMMIT = 100;
const PASSED_CONCLUSIONS: ReadonlySet<unknown> = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
// GitHub's annotation on a job it refused to start, as of 2026-12.
const BILLING_REFUSAL = /recent account payments have failed|spending limit needs to be increased/i;

/** The rollup selection {@link commitChecks} reads, inside a GraphQL `Commit`. */
export const CHECK_ROLLUP_FIELDS = `statusCheckRollup {
  state
  contexts(first: ${CONTEXTS_PER_COMMIT}) {
    totalCount
    nodes {
      ... on CheckRun { name status conclusion detailsUrl checkSuite { app { slug } } annotations(first: 1) { nodes { message } } steps(first: 1) { totalCount } }
      ... on StatusContext { context state targetUrl }
    }
  }
}`;

/** A check run hidden from the token: GitHub answers the rest of the query and lists it as null. */
export function hiddenCheckRun(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.type === "FORBIDDEN" &&
    Array.isArray(error.path) &&
    error.path.includes("contexts")
  );
}

/**
 * A finished Actions job GitHub refused to start for billing: the job ran no
 * step, and its annotation says why. The text alone is not enough, since a
 * job's own output can print it, and other apps' check runs list no steps.
 */
function billingRefused(context: Record<string, unknown>): boolean {
  const suite = isRecord(context.checkSuite) ? context.checkSuite : undefined;
  const app = isRecord(suite?.app) ? suite.app : undefined;
  if (
    app?.slug !== "github-actions" ||
    !isRecord(context.steps) ||
    context.steps.totalCount !== 0
  ) {
    return false;
  }
  const annotations = isRecord(context.annotations) ? context.annotations.nodes : undefined;
  return (
    Array.isArray(annotations) &&
    annotations.some(
      (annotation) =>
        isRecord(annotation) &&
        typeof annotation.message === "string" &&
        BILLING_REFUSAL.test(annotation.message),
    )
  );
}

function contextVerdict(context: unknown): "passed" | "pending" | "refused" | "failed" {
  if (!isRecord(context)) {
    return "failed";
  }
  if (typeof context.state === "string") {
    return context.state === "SUCCESS"
      ? "passed"
      : context.state === "PENDING" || context.state === "EXPECTED"
        ? "pending"
        : "failed";
  }
  if (context.status !== "COMPLETED") {
    return "pending";
  }
  if (PASSED_CONCLUSIONS.has(context.conclusion)) {
    return "passed";
  }
  return billingRefused(context) ? "refused" : "failed";
}

function failedCheck(context: unknown): FailedCheck[] {
  if (!isRecord(context)) {
    return [];
  }
  const name = context.name ?? context.context;
  const url = context.detailsUrl ?? context.targetUrl;
  return typeof name === "string"
    ? [{ name, ...(typeof url === "string" && url ? { url } : {}) }]
    : [];
}

/** A GraphQL `Commit`'s checks, read through {@link CHECK_ROLLUP_FIELDS}; undefined when it has none. */
export function commitChecks(commit: unknown): CommitChecks | undefined {
  const rollup = isRecord(commit) ? commit.statusCheckRollup : undefined;
  const state = isRecord(rollup) ? rollup.state : undefined;
  if (typeof state !== "string") {
    return undefined;
  }
  if (state === "SUCCESS") {
    return { kind: "success" };
  }
  if (state !== "FAILURE" && state !== "ERROR") {
    return { kind: "pending" };
  }
  const contexts = isRecord(rollup) && isRecord(rollup.contexts) ? rollup.contexts : {};
  const nodes = Array.isArray(contexts.nodes) ? contexts.nodes : [];
  const verdicts = nodes.map(contextVerdict);
  const failed = nodes.filter((_, index) => verdicts[index] === "failed");
  if (
    failed.length > 0 ||
    contexts.totalCount !== nodes.length ||
    !verdicts.some((verdict) => verdict === "refused" || verdict === "pending")
  ) {
    return { kind: "failed", checks: failed.flatMap(failedCheck) };
  }
  return verdicts.includes("pending") ? { kind: "pending" } : { kind: "refused" };
}

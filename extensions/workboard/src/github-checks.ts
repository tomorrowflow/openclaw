import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { githubApi, type WorkboardGitHubAccess } from "./node-ticket-publish.js";

/**
 * A failed check run. `billingRefused` is a job GitHub never started because
 * the account's Actions budget is spent or its payment failed: the run fails
 * with no steps and one annotation saying so, which says nothing about the code.
 */
export type FailedCheck = { name: string; url?: string; billingRefused: boolean };

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);
// GitHub's annotation on a job it refused to start, as of 2026-12.
const BILLING_REFUSAL = /recent account payments have failed|spending limit needs to be increased/i;

export function isFailedConclusion(conclusion: unknown): boolean {
  return typeof conclusion === "string" && FAILED_CONCLUSIONS.has(conclusion);
}

async function billingRefused(
  github: WorkboardGitHubAccess,
  token: string,
  repo: string,
  run: Record<string, unknown>,
): Promise<boolean> {
  const output = isRecord(run.output) ? run.output : {};
  if (
    typeof run.id !== "number" ||
    typeof output.annotations_count !== "number" ||
    output.annotations_count < 1
  ) {
    return false;
  }
  const annotations = await githubApi(
    github,
    token,
    "GET",
    `/repos/${repo}/check-runs/${run.id}/annotations`,
  );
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

/**
 * The commit's failed check runs, newest run per check. A run's annotations
 * are read only while every failed run before it was billing-refused, so a
 * real failure costs no further reads.
 */
export async function readFailedChecks(
  github: WorkboardGitHubAccess,
  token: string,
  repo: string,
  commit: string,
): Promise<FailedCheck[]> {
  const reply = await githubApi(
    github,
    token,
    "GET",
    `/repos/${repo}/commits/${commit}/check-runs?filter=latest&per_page=100`,
  );
  const runs = isRecord(reply) && Array.isArray(reply.check_runs) ? reply.check_runs : [];
  const failed: FailedCheck[] = [];
  for (const run of runs) {
    if (!isRecord(run) || typeof run.name !== "string" || !isFailedConclusion(run.conclusion)) {
      continue;
    }
    const allRefused = failed.every((check) => check.billingRefused);
    failed.push({
      name: run.name,
      ...(typeof run.html_url === "string" ? { url: run.html_url } : {}),
      billingRefused: allRefused && (await billingRefused(github, token, repo, run)),
    });
  }
  return failed;
}

/** Every failed check is one GitHub refused to start for billing: no real red. */
export function onlyBillingRefused(checks: readonly FailedCheck[]): boolean {
  return checks.length > 0 && checks.every((check) => check.billingRefused);
}

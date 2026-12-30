// Workboard tests cover the review decision rows a node ticket's rounds leave, and their move out of the worktree JSON.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardCard, WorkboardReviewDecision } from "@openclaw/workboard-contract";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { afterEach, expect, it } from "vitest";
import { redactOperatorCard } from "./card-redaction.js";
import { syncWorkboardAgentEnded } from "./lifecycle-sync.js";
import {
  doneReport,
  endedSession,
  finishNodeTicket,
  git,
  NODE_TARGET,
  removeTempRoots,
} from "./node-ticket.test-support.js";
import {
  publishedReviewRounds,
  withMoveDecision,
  withoutVerificationDecisions,
  withPublishedDecision,
  withVerdictDecision,
  withVerificationDecision,
} from "./review-decisions.js";
import { workboardSqliteBackendEntrypoint } from "./sqlite-backend-entrypoint.test-support.js";
import { WorkboardStore } from "./store.js";
import { createWorkboardSqliteStores } from "./test/database-config.js";
import { sqliteOnly } from "./test/sqlite-only.js";
import { createWorkboardSqliteTestHarness } from "./test/sqlite-store.js";

afterEach(() => {
  removeTempRoots();
});

it("records a reworked round and its accepted rework as four ordered rows with their actors", async () => {
  const { store, card, repos, worktree, handoffs, warn, github } = await finishNodeTicket({});
  await handoffs.resume(warn);
  git(repos.hostRepo, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  github.tokens.set("acme/app", "token-app");
  github.openPulls.push("https://github.com/acme/app/pull/7");
  const verdict = async (body: string, sessionKey: string) =>
    (
      await store.addComment(card.id, { body }, undefined, "agent:dev", sessionKey)
    ).metadata?.comments?.at(-1)?.id;

  const reworkComment = await verdict("Verdict: rework: the flag name is wrong", "agent:dev:r0");
  // The operator's decision is blind to the verdict, and so is its row.
  expect(
    redactOperatorCard(expectDefined(await store.get(card.id), "card"), false).reviewDecisions,
  ).toEqual([]);
  await store.addComment(card.id, { body: "Rename the flag to --strict." });
  await store.move(card.id, "todo", undefined);
  await handoffs.resume(warn);
  await handoffs.resume(warn);
  // The reopen started the rework round on the published branch.
  const { runId, sessionKey } = expectDefined(await store.get(card.id), "card");
  fs.writeFileSync(path.join(worktree, "parser.py"), "strict\n");
  git(worktree, "commit", "-qam", "rename flag");
  await syncWorkboardAgentEnded({
    store,
    event: { runId, success: true, messages: doneReport },
    context: { runId, sessionKey },
    readSessions: endedSession(),
  });
  await handoffs.resume(warn);
  const acceptComment = await verdict("Verdict: accept", "agent:dev:r1");
  await store.move(card.id, "done", undefined);
  await handoffs.resume(warn);

  expect(warn).not.toHaveBeenCalled();
  const decided = expectDefined(await store.get(card.id), "card");
  const at = expect.any(Number);
  expect(decided.reviewDecisions).toEqual([
    {
      id: expect.any(String),
      kind: "verdict",
      round: 0,
      outcome: "rework",
      actor: "agent:dev",
      sessionKey: "agent:dev:r0",
      commentId: reworkComment,
      decidedAt: at,
    },
    {
      id: expect.any(String),
      kind: "operator_decision",
      round: 0,
      outcome: "rework",
      actor: "operator",
      decidedAt: at,
      published: true,
      importedAt: at,
      publishedAt: at,
    },
    {
      id: expect.any(String),
      kind: "verdict",
      round: 1,
      outcome: "accept",
      actor: "agent:dev",
      sessionKey: "agent:dev:r1",
      commentId: acceptComment,
      decidedAt: at,
    },
    {
      id: expect.any(String),
      kind: "operator_decision",
      round: 1,
      outcome: "accept",
      actor: "operator",
      decidedAt: at,
      published: true,
      importedAt: at,
      publishedAt: at,
    },
  ]);
  expect(publishedReviewRounds(decided)).toEqual([
    {
      round: 0,
      verdict: "rework",
      importedAt: at,
      publishedAt: at,
      verdictAt: at,
      verdictSessionKey: "agent:dev:r0",
    },
    {
      round: 1,
      verdict: "accept",
      importedAt: at,
      publishedAt: at,
      verdictAt: at,
      verdictSessionKey: "agent:dev:r1",
    },
  ]);
});

it("counts a verdict posted before a retried decision, and drops a re-run verification", () => {
  const worktree = {
    path: "/wt/card",
    branch: "factory/card",
    baseCommit: "a",
    handoff: { phase: "imported" as const, headCommit: "c".repeat(40), importedAt: 10 },
  };
  const decided = (reviewDecisions?: WorkboardReviewDecision[]): WorkboardCard => ({
    id: "card",
    title: "Card",
    status: "done",
    priority: "normal",
    labels: [],
    position: 0,
    createdAt: 1,
    updatedAt: 1,
    metadata: { automation: { target: { ...NODE_TARGET, worktree } } },
    reviewDecisions,
  });
  const verdict = (id: string, outcome: "accept" | "rework", createdAt: number) =>
    ({ id, body: `Verdict: ${outcome}`, createdAt, source: "agent:dev" }) as const;
  const verified = withVerificationDecision(decided(), "verification", {
    phase: "done",
    round: 0,
    headCommit: worktree.handoff.headCommit,
    startedAt: 11,
    endedAt: 12,
    verdict: "error",
    summary: "",
    findings: [],
  });
  const first = withMoveDecision(
    decided(withVerdictDecision(decided(verified), verdict("v1", "rework", 20), undefined)),
    30,
  );
  // The publish failed; a new verdict lands and the operator makes the same move again.
  const late = withVerdictDecision(decided(first), verdict("v2", "accept", 40), undefined);
  const retried = withMoveDecision(decided(late), 50);
  expect(retried.map((row) => [row.kind, row.decidedAt])).toEqual([
    ["verification", 12],
    ["verdict", 20],
    ["verdict", 40],
    ["operator_decision", 50],
  ]);
  const rerun = decided(withoutVerificationDecisions(decided(retried)));
  expect(publishedReviewRounds(decided(withPublishedDecision(rerun, 60)))).toEqual([
    { round: 0, verdict: "accept", importedAt: 10, publishedAt: 60, verdictAt: 20 },
  ]);
});

it("records a verification that could not run or left no report on its decision row", () => {
  const card = { reviewDecisions: [] } as unknown as WorkboardCard;
  const base = {
    phase: "done" as const,
    round: 0,
    headCommit: "c".repeat(40),
    startedAt: 11,
    endedAt: 12,
    verdict: "error" as const,
    summary: "",
    findings: [],
  };
  const [notRun] = withVerificationDecision(card, "verification", { ...base, notRun: true });
  const [missing] = withVerificationDecision(card, "crossVerification", {
    ...base,
    reportMissing: true,
  });
  expect(notRun).toMatchObject({ kind: "verification", notRun: true });
  expect(missing).toMatchObject({ kind: "cross_verification", reportMissing: true });
});

sqliteOnly(
  "upgrades a schema 5 file: published rounds and a waiting round become rows",
  async () => {
    const harness = createWorkboardSqliteTestHarness();
    const node = { metadata: { automation: { target: NODE_TARGET } } };
    const shipped = await harness.store.create({ title: "Shipped", status: "done", ...node });
    const waiting = await harness.store.create({ title: "Waiting", status: "todo", ...node });
    const plain = await harness.store.create({ title: "Plain", status: "todo", ...node });
    await harness.store.addComment(waiting.id, { body: "Looks odd." }, undefined, "agent:dev");
    const verdictComment = (
      await harness.store.addComment(
        waiting.id,
        { body: "**Verdict:** rework: empty input" },
        undefined,
        "agent:dev",
      )
    ).metadata?.comments?.at(-1);
    await harness.store.close();
    // The file as schema 5 left it, on a physical file this process has not admitted.
    const { dbPath } = harness;
    fs.renameSync(dbPath, `${dbPath}.seed`);
    fs.copyFileSync(`${dbPath}.seed`, dbPath);
    const verification = {
      verdict: "pass",
      model: "openai/gpt-6-sol",
      startedAt: 20,
      endedAt: 30,
      sessionKey: "agent:verifier:verify-r1",
      visual: { verifier: "looks_right", operator: "problem" },
    };
    const reviews = [
      { round: 0, verdict: "missed" },
      {
        round: 1,
        verdict: "accept",
        importedAt: 10,
        publishedAt: 50,
        verdictAt: 40,
        verdictSessionKey: "agent:dev:review-r1",
        verification,
        crossVerification: { verdict: "fail", model: "openai/gpt-6-sol" },
      },
      {
        round: 2,
        verdict: "accept",
        importedAt: 60,
        publishedAt: 70,
        decidedBy: "agent",
        sampled: true,
        readAt: 80,
        rung: "c",
      },
    ];
    const worktree = { path: "/wt/card", branch: "factory/card", baseCommit: "a" };
    const head = "c".repeat(40);
    const db = new DatabaseSync(dbPath);
    const legacy = db.prepare(
      "UPDATE workboard_cards SET automation_json = json_set(automation_json, '$.target.worktree', json(?)) WHERE id = ?",
    );
    legacy.run(
      JSON.stringify({
        ...worktree,
        rework: { round: 2, pullRequestUrl: "https://github.com/acme/app/pull/7", acceptedAt: 50 },
        handoff: {
          phase: "published",
          headCommit: head,
          importedAt: 60,
          publishedAt: 70,
          pullRequestUrl: "https://github.com/acme/app/pull/7",
        },
        reviews,
      }),
      shipped.id,
    );
    legacy.run(
      JSON.stringify({
        ...worktree,
        handoff: {
          phase: "imported",
          headCommit: head,
          importedAt: 1,
          verdictSessionKey: "agent:dev:review-waiting",
        },
        verification: {
          phase: "done",
          round: 0,
          headCommit: head,
          startedAt: 2,
          endedAt: 3,
          sessionKey: "agent:verifier:verify-r0",
          verdict: "fail",
          summary: "pytest fails",
          findings: [],
        },
      }),
      waiting.id,
    );
    db.exec(
      `DROP TABLE workboard_review_decisions;
         UPDATE workboard_schema_migrations SET id = 'schema-5' WHERE id = 'schema-7';`,
    );
    db.close();

    const stores = createWorkboardSqliteStores({
      dbPath,
      workerModuleUrl: resolveRuntimeWorkerUrl(workboardSqliteBackendEntrypoint),
    });
    const reopened = new WorkboardStore(stores.cards, stores);
    try {
      const migrated = expectDefined(await reopened.get(shipped.id), "shipped");
      expect(publishedReviewRounds(migrated)).toEqual(reviews);
      expect(migrated.metadata?.automation?.target?.worktree).not.toHaveProperty("reviews");
      expect(
        migrated.reviewDecisions?.map(({ round, kind, outcome, actor }) => ({
          round,
          kind,
          outcome,
          actor,
        })),
      ).toEqual([
        // The operator reworked round 0: the ticket reached rework round 1.
        { round: 0, kind: "operator_decision", outcome: "rework", actor: "operator" },
        { round: 1, kind: "verification", outcome: "pass", actor: "agent:verifier" },
        { round: 1, kind: "cross_verification", outcome: "fail", actor: "agent:verifier" },
        { round: 1, kind: "verdict", outcome: "accept", actor: "agent:dev" },
        { round: 1, kind: "operator_decision", outcome: "rework", actor: "operator" },
        { round: 2, kind: "verdict", outcome: "accept", actor: "agent:unknown" },
        { round: 2, kind: "operator_decision", outcome: "accept", actor: "agent:unknown" },
      ]);
      expect((await reopened.get(waiting.id))?.reviewDecisions).toEqual([
        {
          id: expect.any(String),
          kind: "verification",
          round: 0,
          outcome: "fail",
          actor: "agent:verifier",
          sessionKey: "agent:verifier:verify-r0",
          decidedAt: 3,
          startedAt: 2,
        },
        {
          id: expect.any(String),
          kind: "verdict",
          round: 0,
          outcome: "rework",
          actor: "agent:dev",
          sessionKey: "agent:dev:review-waiting",
          commentId: verdictComment?.id,
          decidedAt: verdictComment?.createdAt,
        },
      ]);
      expect((await reopened.get(plain.id))?.reviewDecisions).toBeUndefined();
    } finally {
      await reopened.close();
    }
    const stored = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        stored
          .prepare("SELECT COUNT(*) AS n FROM workboard_cards WHERE automation_json LIKE ?")
          .get('%"reviews"%'),
      ).toEqual({ n: 0 });
      expect(
        stored.prepare("SELECT id FROM workboard_schema_migrations WHERE id = 'schema-7'").all(),
      ).toHaveLength(1);
    } finally {
      stored.close();
    }
  },
);

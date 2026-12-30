// Workboard tests cover holding an imported round until its verification and verdict exist.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import type { WorkboardCard, WorkboardNodeVerification } from "@openclaw/workboard-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactOperatorCard } from "./card-redaction.js";
import { nodeTicketTarget } from "./node-ticket.js";
import {
  createHostRepo,
  memoryStartHolds,
  postVerdict,
  startNodeCard,
} from "./node-ticket.test-support.js";
import { nodeReviewReadiness, REVIEW_READINESS_DEADLINE_MS } from "./review-readiness.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";
import { createWorkboardTools } from "./tools.js";

const HEAD = "b".repeat(40);
const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "workboard-ready-"));
  roots.push(root);
  return root;
}

/**
 * A docs ticket at rung b imported as the bundle import leaves it, waiting in
 * review. `hostRepo` gives it a real host clone, which an agent's accept reads.
 */
async function importedTicket(params: { verify?: boolean; hostRepo?: boolean } = {}) {
  const host = params.hostRepo ? createHostRepo(tempRoot()) : undefined;
  const headCommit = host?.headCommit ?? HEAD;
  const store = createWorkboardSqliteTestStore();
  await store.upsertBoard({
    id: "default",
    orchestration: { classRungs: { docs: { rung: "b", sampleEvery: 1 } } },
  });
  const { card } = await startNodeCard(store, undefined, host?.target, ["class:docs"]);
  const running = expectDefined(await store.get(card.id), "running card");
  const claim = expectDefined(running.metadata?.claim, "claim");
  const worktree = expectDefined(nodeTicketTarget(running)?.worktree, "worktree");
  await store.setNodeHandoff(
    card.id,
    {
      worktreePath: worktree.path,
      handoff: {
        phase: "imported",
        headCommit,
        importedAt: Date.now(),
        ...(params.verify ? { verify: true as const } : {}),
      },
    },
    claim,
  );
  await store.releaseClaim(card.id, {
    ownerId: claim.ownerId,
    token: claim.token,
    status: "review",
  });
  const settleVerification = async (
    verdict: "pass" | "fail" | "notRun" = "pass",
    startedAt = Date.now(),
  ) => {
    const verification: WorkboardNodeVerification = {
      phase: "done",
      round: 0,
      headCommit,
      startedAt,
      endedAt: Date.now(),
      ...(verdict === "notRun"
        ? { verdict: "error", summary: "Verification did not run: m: 429", notRun: true }
        : { verdict, summary: "checked" }),
      findings: [],
    };
    await store.setNodeVerification(card.id, { worktreePath: worktree.path, verification });
  };
  const startVerification = async (startedAt = Date.now()) => {
    await store.setNodeVerification(card.id, {
      worktreePath: worktree.path,
      verification: {
        phase: "running",
        round: 0,
        headCommit,
        startedAt,
        sessionKey: "agent:verifier:verify-r0-v0",
        path: path.join(worktree.path, "verify"),
      },
    });
  };
  return { store, card, settleVerification, startVerification };
}

function agentMove(store: WorkboardStore, id: string) {
  const move = createWorkboardTools({ store, context: { agentId: "dev" } }).find(
    (tool) => tool.name === "workboard_move",
  );
  return async () =>
    await expectDefined(move, "workboard_move").execute("move", { id, status: "done" });
}

const VERIFYING = "verification is still running";
const HELD =
  "This round's verifier waits for the deploy's start hold to end; decide once its comment arrives.";
const NO_VERDICT = "hasn't posted its verdict";

describe("imported round readiness", () => {
  it("refuses the operator's decision until the verification and the verdict exist", async () => {
    const { store, card, settleVerification } = await importedTicket({ verify: true });

    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(VERIFYING);
    await settleVerification();
    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(NO_VERDICT);
    expect((await store.get(card.id))?.status).toBe("review");

    await postVerdict(store, card.id);
    await expect(store.move(card.id, "done", undefined)).resolves.toMatchObject({ status: "done" });
  });

  it("refuses the operator's accept of a round whose verification did not run until a re-run finishes", async () => {
    const { store, card, settleVerification } = await importedTicket({ verify: true });
    await settleVerification("notRun");
    await postVerdict(store, card.id);

    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(
      "Re-run it with workboard.cards.verify once a verifier model is available",
    );
    // Past the readiness deadline too: nothing verified the round.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REVIEW_READINESS_DEADLINE_MS });
    await expect(store.move(card.id, "done", undefined)).rejects.toThrow("did not run");
    expect((await store.get(card.id))?.status).toBe("review");

    await store.dropNodeVerification(card.id);
    await settleVerification("fail");
    await expect(store.move(card.id, "done", undefined)).resolves.toMatchObject({ status: "done" });
  });

  it("waits only for the verdict when the board had no verifier at import", async () => {
    const { store, card } = await importedTicket();

    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(NO_VERDICT);
    await postVerdict(store, card.id);
    await expect(store.move(card.id, "done", undefined)).resolves.toMatchObject({ status: "done" });
  });

  it("leaves an agent's move to its acceptance checks, which ask it for its verdict", async () => {
    const { store, card } = await importedTicket({ verify: true, hostRepo: true });
    const move = agentMove(store, card.id);

    await expect(move()).rejects.toThrow("as a comment first");
    await postVerdict(store, card.id);
    await move();
    expect((await store.get(card.id))?.status).toBe("done");
  });

  it("lets the operator decide a round that never got them once the deadline passed", async () => {
    const { store, card } = await importedTicket({ verify: true });

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REVIEW_READINESS_DEADLINE_MS });
    await expect(store.move(card.id, "done", undefined)).resolves.toMatchObject({ status: "done" });
  });

  it("keeps a round whose verifier the deploy holds verifying until the deadline after its verification starts", async () => {
    const { store, card, startVerification } = await importedTicket({ verify: true });
    await store.upsertBoard({
      id: "default",
      orchestration: {
        classRungs: { docs: { rung: "a" } },
        operatorDelegate: { agentId: "chef" },
      },
    });
    store.startHolds = memoryStartHolds();
    await store.startHolds.hold(Date.now() + 2 * REVIEW_READINESS_DEADLINE_MS);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + REVIEW_READINESS_DEADLINE_MS });
    const chefMove = createWorkboardTools({ store, context: { agentId: "chef" } }).find(
      (tool) => tool.name === "workboard_move",
    );
    const verifying = async () => {
      const overview = await store.overview("default");
      expect(overview.needsYou).toEqual([]);
      expect(overview.inFlight).toEqual([
        expect.objectContaining({
          cardId: card.id,
          stage: expect.objectContaining({ kind: "verifying" }),
        }),
      ]);
    };

    await verifying();
    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(HELD);
    await expect(
      expectDefined(chefMove, "workboard_move").execute("move", { id: card.id, status: "done" }),
    ).rejects.toThrow(HELD);

    await store.startHolds.release();
    const startedAt = Date.now();
    await startVerification(startedAt);
    await verifying();
    await expect(store.move(card.id, "todo", undefined)).rejects.toThrow(VERIFYING);
    vi.setSystemTime(startedAt + REVIEW_READINESS_DEADLINE_MS - 1);
    await verifying();

    vi.setSystemTime(startedAt + REVIEW_READINESS_DEADLINE_MS);
    expect((await store.overview("default")).needsYou).toEqual([
      expect.objectContaining({ cardId: card.id, reason: "decide" }),
    ]);
  });

  it("lets the operator rework a round whose verifier the deploy holds, not the operator delegate", async () => {
    const { store, card } = await importedTicket({ verify: true });
    await store.upsertBoard({
      id: "default",
      orchestration: {
        classRungs: { docs: { rung: "a" } },
        operatorDelegate: { agentId: "chef" },
      },
    });
    store.startHolds = memoryStartHolds();
    await store.startHolds.hold(Date.now() + REVIEW_READINESS_DEADLINE_MS);
    const chefTool = (name: string) =>
      expectDefined(
        createWorkboardTools({ store, context: { agentId: "chef" } }).find(
          (tool) => tool.name === name,
        ),
        name,
      );
    await chefTool("workboard_comment").execute("comment", {
      id: card.id,
      body: "Handle the empty input.",
    });

    await expect(
      chefTool("workboard_move").execute("move", { id: card.id, status: "todo" }),
    ).rejects.toThrow(HELD);
    await expect(store.move(card.id, "done", undefined)).rejects.toThrow(HELD);
    await expect(store.move(card.id, "todo", undefined)).resolves.toMatchObject({
      status: "todo",
    });
  });

  it("starts the operator's wait when the later of the verification and the verdict arrives", async () => {
    const importedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: importedAt });
    const { store, card, settleVerification } = await importedTicket({ verify: true });
    const operatorView = async () =>
      redactOperatorCard(expectDefined(await store.get(card.id), "card"), false);

    vi.setSystemTime(importedAt + 6 * 60_000);
    await settleVerification("pass", importedAt + 60_000);
    expect((await operatorView()).stage).toEqual({
      kind: "reviewing",
      since: importedAt + 6 * 60_000,
    });

    vi.setSystemTime(importedAt + 8 * 60_000);
    await postVerdict(store, card.id);
    const ready = await operatorView();
    expect(ready.stage).toEqual({ kind: "awaiting_review", since: importedAt + 8 * 60_000 });
    expect(ready.reviewTimes).toEqual([
      {
        round: 0,
        importedAt,
        verification: { startedAt: importedAt + 60_000, endedAt: importedAt + 6 * 60_000 },
        verdictAt: importedAt + 8 * 60_000,
      },
    ]);
  });
});

describe("rung c readiness", () => {
  it("waits for the cross-verification after a passed verification, not after a failed one", () => {
    const handoff = {
      phase: "imported" as const,
      headCommit: "h",
      importedAt: 100,
      verify: true as const,
      crossVerify: true as const,
    };
    const done = (verdict: "pass" | "fail", endedAt: number) => ({
      phase: "done" as const,
      round: 0,
      headCommit: "h",
      startedAt: 100,
      endedAt,
      verdict,
      summary: "",
      findings: [],
    });
    const card: WorkboardCard = {
      id: "c",
      title: "c",
      status: "review",
      priority: "normal",
      labels: ["class:docs"],
      position: 0,
      createdAt: 0,
      updatedAt: 0,
      metadata: {
        comments: [{ id: "v", body: "Verdict: accept", createdAt: 150, source: "agent:dev" }],
      },
    };
    const worktree = { path: "/wt", branch: "b", baseCommit: "a", rung: "c" as const, handoff };
    const readiness = (verification: object) =>
      nodeReviewReadiness(card, { ...worktree, ...verification }, handoff, 200);

    expect(readiness({ verification: done("pass", 120) })).toEqual({
      kind: "verifying",
      since: 100,
      held: false,
    });
    expect(
      readiness({ verification: done("pass", 120), crossVerification: done("pass", 180) }),
    ).toEqual({ kind: "ready", since: 180 });
    expect(readiness({ verification: done("fail", 120) })).toEqual({ kind: "ready", since: 150 });
    const crossStartedAt = 100 + REVIEW_READINESS_DEADLINE_MS - 1;
    expect(
      nodeReviewReadiness(
        card,
        {
          ...worktree,
          verification: done("pass", 120),
          crossVerification: {
            phase: "running",
            round: 0,
            headCommit: "h",
            startedAt: crossStartedAt,
            sessionKey: "agent:verifier-claude:x",
            path: "/x",
          },
        },
        handoff,
        100 + REVIEW_READINESS_DEADLINE_MS,
      ),
    ).toMatchObject({ kind: "incomplete", missing: ["verification"] });
  });
});

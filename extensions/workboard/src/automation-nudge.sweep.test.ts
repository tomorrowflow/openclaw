// Workboard tests cover the hourly sweep that runs a board's automation only while work waits on it.
import { expectDefined } from "@openclaw/normalization-core";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkboardAutomationNudgeService } from "./automation-nudge.js";
import { nudgeContext } from "./lifecycle-sync.test-support.js";
import { nodeTicketTarget } from "./node-ticket.js";
import { postVerdict, startNodeCard } from "./node-ticket.test-support.js";
import type { WorkboardStore } from "./store.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const START_DELAY_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

afterEach(() => {
  vi.useRealTimers();
});

/** A rung a node ticket whose imported round waits in review for the board automation's verdict. */
async function importRound(store: WorkboardStore) {
  const { card } = await startNodeCard(store);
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

/** Advances fake time, then lets a sweep's store reads, which fake timers cannot drive, settle. */
async function advance(store: WorkboardStore, ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await store.listBoards();
  await store.list();
  await vi.advanceTimersByTimeAsync(0);
}

async function startSweep(store: WorkboardStore, enqueueRun = vi.fn()) {
  enqueueRun.mockResolvedValue({ ok: true, ran: true });
  const service = createWorkboardAutomationNudgeService({ store });
  await service.start({
    ...nudgeContext(enqueueRun),
    scheduler: createTestPluginServiceScheduler(),
  });
  return { service, enqueueRun };
}

describe("Workboard automation sweep", () => {
  it("runs the board automation once per waiting round, and not after its verdict", async () => {
    vi.useFakeTimers();
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "default", automationJobId: "job-review" });
    const { service, enqueueRun } = await startSweep(store);
    try {
      await advance(store, START_DELAY_MS);
      expect(enqueueRun, "an idle board").not.toHaveBeenCalled();

      const card = await importRound(store);
      await advance(store, HOUR_MS);
      expect(enqueueRun.mock.calls).toEqual([["job-review", "if-enabled"]]);

      // At rung a the round then waits for the operator, not the automation.
      await postVerdict(store, card.id);
      await advance(store, HOUR_MS);
      expect(enqueueRun).toHaveBeenCalledOnce();
    } finally {
      service.stop();
    }
  });

  it("leaves a busy job alone until the next sweep", async () => {
    vi.useFakeTimers();
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "default", automationJobId: "job-review" });
    await importRound(store);
    const enqueueRun = vi.fn();
    enqueueRun.mockResolvedValueOnce({ ok: true, ran: false, reason: "already-running" });
    const { service } = await startSweep(store, enqueueRun);
    try {
      await advance(store, START_DELAY_MS);
      expect(enqueueRun).toHaveBeenCalledOnce();
      await advance(store, HOUR_MS - 60_000);
      expect(enqueueRun, "no rerun after the cooldown").toHaveBeenCalledOnce();
      await advance(store, 60_000);
      expect(enqueueRun).toHaveBeenCalledTimes(2);
    } finally {
      service.stop();
    }
  });
});

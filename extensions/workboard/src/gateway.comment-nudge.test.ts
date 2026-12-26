import { describe, expect, it, vi } from "vitest";
import { createWorkboardAutomationNudgeService } from "./automation-nudge.js";
import { registerWorkboardGatewayMethods } from "./gateway.js";
import { nudgeContext } from "./lifecycle-sync.test-support.js";
import { importNodeRound, startNodeCard } from "./node-ticket.test-support.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

describe("workboard.cards.comment automation nudge", () => {
  it("nudges the board job once for an operator comment and never for a cron run's", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "factory", automationJobId: "job-chef" });
    await store.upsertBoard({ id: "planning", automationJobId: "job-planning" });
    const chefCard = await store.create({
      title: "Chef decision",
      status: "todo",
      boardId: "factory",
    });
    const cronCard = await store.create({
      title: "Cron note",
      status: "todo",
      boardId: "planning",
    });
    const request = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const service = createWorkboardAutomationNudgeService({ store });
    await service.start(nudgeContext(request));
    const { api, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api, store, onOperatorComment: service.nudge });
    try {
      const respond = await invoke("workboard.cards.comment", {
        id: chefCard.id,
        body: "Go with option B.",
      });
      expect(respond).toHaveBeenCalledWith(true, {
        card: expect.objectContaining({
          metadata: expect.objectContaining({
            comments: [expect.objectContaining({ body: "Go with option B.", source: "operator" })],
          }),
        }),
      });
      expect(request.mock.calls).toEqual([["job-chef", "if-enabled"]]);

      const cronRespond = await invoke(
        "workboard.cards.comment",
        { id: cronCard.id, body: "Reviewed." },
        {
          client: {
            internal: { agentRuntimeIdentity: { sessionKey: "agent:chef:cron:job-chef:run:1" } },
          },
        },
      );
      expect(cronRespond.mock.calls[0]?.[0]).toBe(true);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      service.stop();
    }
  });

  it("also runs the board's operator delegate job, except for a comment left to a node ticket", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({
      id: "default",
      automationJobId: "job-review",
      orchestration: { operatorDelegate: { agentId: "chef", automationJobId: "job-chef" } },
    });
    const request = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const service = createWorkboardAutomationNudgeService({ store });
    const { api, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api, store, onOperatorComment: service.nudge });
    try {
      const { card: running } = await startNodeCard(store);
      await service.start(nudgeContext(request));
      await invoke("workboard.cards.comment", { id: running.id, body: "rework as recommended" });
      expect(request).not.toHaveBeenCalled();

      const card = await store.create({ title: "Plan", status: "backlog", boardId: "default" });
      service.stop();
      await service.start(nudgeContext(request));
      await invoke("workboard.cards.comment", { id: card.id, body: "Release this one." });
      expect(request.mock.calls.toSorted()).toEqual([
        ["job-chef", "if-enabled"],
        ["job-review", "if-enabled"],
      ]);
    } finally {
      service.stop();
    }
  });

  it("leaves a comment on a running node ticket to the ticket unless a round waits on the board job", async () => {
    const store = createWorkboardSqliteTestStore();
    await store.upsertBoard({ id: "default", automationJobId: "job-review" });
    const request = vi.fn().mockResolvedValue({ ok: true, ran: true });
    const debug = vi.fn();
    const service = createWorkboardAutomationNudgeService({ store });
    // Each step starts the service afresh, which ends the previous step's cooldown.
    const restart = async () => {
      service.stop();
      await service.start(
        nudgeContext(request, { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug }),
      );
    };
    const { api, invoke } = createGatewayMethodCapture();
    registerWorkboardGatewayMethods({ api, store, onOperatorComment: service.nudge });
    const comment = async (id: string) =>
      (await invoke("workboard.cards.comment", { id, body: "rework as recommended" })).mock
        .calls[0]?.[0];
    try {
      const { card: running } = await startNodeCard(store);
      await restart();
      expect(await comment(running.id)).toBe(true);
      expect(request).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(
        expect.stringContaining("nudge skipped for board default"),
      );

      // Once a round on the board waits for its verdict, a comment runs the job.
      await importNodeRound(store);
      await restart();
      expect(await comment(running.id)).toBe(true);
      expect(request.mock.calls).toEqual([["job-review", "if-enabled"]]);
    } finally {
      service.stop();
    }
  });
});

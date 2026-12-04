import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { WorkboardChangelogView } from "../../lib/workboard/types.ts";
import { mountPage } from "./workboard-page.test-support.ts";

const PR = "https://github.com/acme/app/pull/7";
const proposal = { level: "at_risk", reason: "The verifier node is offline." } as const;
const entry: WorkboardChangelogView["entries"][number] = {
  id: "entry-1",
  boardId: "app",
  kind: "period",
  windowStart: Date.parse("2026-12-02T12:00:00Z"),
  windowEnd: Date.parse("2026-12-04T12:00:00Z"),
  createdAt: Date.parse("2026-12-04T12:00:00Z"),
  narrative: "Retry uploads shipped.",
  proposedHealth: proposal,
  facts: {
    cards: [{ cardId: "card-7", title: "Retry uploads", pullRequestUrl: PR, reworkRounds: 0 }],
    reworks: [],
    rungChanges: [],
  },
};

function boardResult() {
  return {
    cards: [],
    boards: [
      {
        id: "app",
        name: "App",
        total: 0,
        active: 0,
        archived: 0,
        byStatus: {},
        orchestration: {
          defaultTarget: {
            kind: "node-claude",
            nodeId: "mac-factory",
            repoPath: "/repos/app",
            worktreesRoot: "/worktrees",
            hostRepoPath: "/host/app",
          },
        },
      },
    ],
  };
}

async function mountProjectBoard(
  initial: WorkboardChangelogView,
  onUpdate: (id: string, patch: Record<string, unknown>) => WorkboardChangelogView = () => initial,
) {
  const page = mountPage({ boardId: "app" });
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  let view = initial;
  page.request.mockImplementation(async (method, params) => {
    switch (method) {
      case "workboard.cards.list":
        return boardResult();
      case "workboard.cards.trust":
        return { boardId: "app", generatedAt: 1, total: { tickets: 0 }, classes: [], weeks: [] };
      case "workboard.changelog.list":
        return view;
      case "workboard.changelog.update": {
        const { id, ...patch } = params as { id: string } & Record<string, unknown>;
        view = onUpdate(id, patch);
        return { entry };
      }
      default:
        return request(method, params);
    }
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();
  const button = await vi.waitFor(() => {
    const chip = page.container.querySelector<HTMLElement>(".workboard-changelog-button");
    expect(chip?.dataset.freshness).toBe(initial.health.freshness);
    return expectDefined(chip, "health chip");
  });
  const panel = expectDefined(
    page.container.querySelector<HTMLElement>(".workboard-changelog"),
    "changelog popover",
  );
  panel.showPopover();
  await vi.waitFor(() => expect(panel.textContent).toContain(entry.narrative));
  const press = (label: string) =>
    expectDefined(
      [...panel.querySelectorAll("button")].find((candidate) => candidate.textContent === label),
      `${label} button`,
    ).click();
  return { page, button, panel, press };
}

it("labels the chip with the confirmed health and how current the changelog is", async () => {
  const { button } = await mountProjectBoard({
    entries: [entry],
    health: {
      confirmed: { level: "on_track", confirmedAt: entry.windowStart },
      freshness: "very_stale",
    },
  });

  expect(button.getAttribute("aria-label")).toBe(
    "Board health: On track. The health was confirmed over a week ago, and cards moved since.",
  );
});

it("re-confirms the confirmed level from an unconfirmed newest entry without a pending dot", async () => {
  const same = { level: "on_track", reason: "Still steady." } as const;
  const { page, button, panel, press } = await mountProjectBoard(
    {
      entries: [{ ...entry, proposedHealth: same }],
      health: {
        confirmed: { level: "on_track", confirmedAt: entry.windowStart },
        proposal: { ...same, entryId: entry.id, differs: false },
        freshness: "very_stale",
      },
    },
    () => ({
      entries: [entry],
      health: { confirmed: { ...same, confirmedAt: Date.now() }, freshness: "fresh" },
    }),
  );

  expect(button.querySelector(".workboard-changelog-button__pending")).toBeNull();
  press("Accept");

  await vi.waitFor(() => expect(button.dataset.freshness).toBe("fresh"));
  expect(page.request).toHaveBeenCalledWith("workboard.changelog.update", {
    id: entry.id,
    confirmHealth: same,
  });
  expect(panel.textContent).not.toContain("Accept");
});

it("keeps the editor open and explains when an edit is saved empty", async () => {
  const { page, panel, press } = await mountProjectBoard({
    entries: [entry],
    health: { freshness: "fresh" },
  });

  press("Edit");
  const editor = await vi.waitFor(() => expectDefined(panel.querySelector("textarea"), "editor"));
  editor.value = "   ";
  press("Save");

  await vi.waitFor(() =>
    expect(panel.querySelector("[role=alert]")?.textContent).toContain("empty"),
  );
  expect(panel.querySelector("textarea")).not.toBeNull();
  expect(page.request).not.toHaveBeenCalledWith("workboard.changelog.update", expect.anything());
});

it("rereads the changelog only for a change that moved cards", async () => {
  const { page } = await mountProjectBoard({ entries: [entry], health: { freshness: "fresh" } });
  const reads = () =>
    page.request.mock.calls.filter(([method]) => method === "workboard.changelog.list").length;
  const emit = (change: object) => page.fixture.emit?.("plugin.workboard.changed", change);
  expect(emit).toBeDefined();
  const before = reads();

  emit({ epoch: "e", revision: 5, cardsRevision: 3, sessionsRevision: 1 });
  await vi.waitFor(() => expect(reads()).toBe(before + 1));
  emit({ epoch: "e", revision: 6, cardsRevision: 3, sessionsRevision: 2 });
  emit({ epoch: "e", revision: 7, cardsRevision: 4, sessionsRevision: 2 });
  await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(before + 2));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });
  expect(reads()).toBe(before + 2);
});

it("shows a project board's health, lists its entries, and confirms an accepted proposal", async () => {
  const { page, button, panel, press } = await mountProjectBoard(
    {
      entries: [entry],
      health: {
        confirmed: { level: "on_track", confirmedAt: entry.windowStart },
        proposal: { ...proposal, entryId: entry.id, differs: true },
        freshness: "stale",
      },
    },
    () => ({
      entries: [entry],
      health: { confirmed: { ...proposal, confirmedAt: Date.now() }, freshness: "fresh" },
    }),
  );

  expect(button.dataset.health).toBe("on_track");
  expect(button.querySelector(".workboard-changelog-button__pending")).not.toBeNull();
  expect(panel.textContent).toContain("Unreviewed");
  expect(panel.textContent).toContain(proposal.reason);
  expect(panel.querySelector("details a")?.getAttribute("href")).toBe(PR);

  press("Accept");

  await vi.waitFor(() => expect(button.dataset.health).toBe("at_risk"));
  expect(page.request).toHaveBeenCalledWith("workboard.changelog.update", {
    id: entry.id,
    confirmHealth: proposal,
  });
  expect(button.dataset.freshness).toBe("fresh");
  expect(button.querySelector(".workboard-changelog-button__pending")).toBeNull();
});

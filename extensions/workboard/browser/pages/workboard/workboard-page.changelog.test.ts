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

it("shows a project board's health, lists its entries, and confirms an accepted proposal", async () => {
  const page = mountPage({ boardId: "app" });
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  let view: WorkboardChangelogView = {
    entries: [entry],
    health: {
      confirmed: { level: "on_track", confirmedAt: entry.windowStart },
      proposal: { ...proposal, entryId: entry.id },
      freshness: "stale",
    },
  };
  page.request.mockImplementation(async (method, params) => {
    switch (method) {
      case "workboard.cards.list":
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
      case "workboard.cards.trust":
        return { boardId: "app", generatedAt: 1, total: { tickets: 0 }, classes: [], weeks: [] };
      case "workboard.changelog.list":
        return view;
      case "workboard.changelog.update":
        view = {
          entries: [entry],
          health: { confirmed: { ...proposal, confirmedAt: Date.now() }, freshness: "fresh" },
        };
        return { entry };
      default:
        return request(method, params);
    }
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();

  const button = await vi.waitFor(() => {
    const chip = page.container.querySelector<HTMLElement>(".workboard-changelog-button");
    expect(chip?.dataset.health).toBe("on_track");
    return expectDefined(chip, "health chip");
  });
  expect(button.dataset.freshness).toBe("stale");
  expect(button.querySelector(".workboard-changelog-button__pending")).not.toBeNull();

  const panel = expectDefined(
    page.container.querySelector<HTMLElement>(".workboard-changelog"),
    "changelog popover",
  );
  panel.showPopover();
  await vi.waitFor(() => expect(panel.textContent).toContain("Retry uploads shipped."));
  expect(panel.textContent).toContain("Unreviewed");
  expect(panel.textContent).toContain(proposal.reason);
  expect(panel.querySelector("details a")?.getAttribute("href")).toBe(PR);

  const accept = [...panel.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Accept",
  );
  expectDefined(accept, "Accept button").click();

  await vi.waitFor(() => expect(button.dataset.health).toBe("at_risk"));
  expect(page.request).toHaveBeenCalledWith("workboard.changelog.update", {
    id: entry.id,
    confirmHealth: proposal,
  });
  expect(button.dataset.freshness).toBe("fresh");
  expect(button.querySelector(".workboard-changelog-button__pending")).toBeNull();
});

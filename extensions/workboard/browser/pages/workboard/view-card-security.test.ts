import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import type {
  WorkboardSecurityBoard,
  WorkboardSecurityCardRead,
  WorkboardSecurityFinding,
  WorkboardSecuritySummary,
} from "@openclaw/workboard-contract";
import { render } from "@solidjs/web";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeCardsPayload } from "../../lib/workboard/normalization.ts";
import {
  createWorkboardCard,
  createWorkboardTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { BoardSecurityBadge } from "./view-card-security.tsx";
import { createWorkboardView } from "./view.test-support.ts";

const text = (element: Element | null | undefined) =>
  element?.textContent?.replace(/\s+/g, " ").trim();

const FINDING: WorkboardSecurityFinding = {
  key: "sec:voice-diary:0123456789ab",
  productId: 1,
  scanner: "Semgrep OSS",
  rule: "python.sqlalchemy.security.sqlalchemy-execute-raw-query",
  severity: "high",
  locationsDigest: "d1",
};

const READ: WorkboardSecurityCardRead = {
  finding: FINDING,
  productUrl: "http://so.test/#/products/1/show",
  observations: [
    {
      id: 13,
      url: "http://so.test/#/observations/13/show",
      location: "server/webapp/db.py:832",
      severity: "high",
      status: "Open",
      firstSeen: "2026-12-04T17:07:31+01:00",
      lastSeen: "2026-12-04T17:07:31+01:00",
    },
  ],
};

function securityCard(finding: WorkboardSecurityFinding | undefined) {
  const [card] = normalizeCardsPayload({
    cards: [
      createWorkboardCard({
        status: "triage",
        ...(finding ? { metadata: { automation: { security: finding } } } : {}),
      }),
    ],
  }).cards;
  return expectDefined(card, "card");
}

function renderDrawer(card: ReturnType<typeof securityCard>, read: WorkboardSecurityCardRead) {
  const client = createWorkboardTestClient((method, params) => {
    expect([method, params]).toEqual(["workboard.security.card", { id: card.id }]);
    return read;
  });
  const view = createWorkboardView({ client, connected: true });
  view.state.cards = [card];
  view.state.detailCardId = card.id;
  view.state.detailTab = "security";
  view.renderView();
  return view.container;
}

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }
});

describe("Security tab", () => {
  it("lists the group's gate-failing locations with links into SecObserve", async () => {
    const container = renderDrawer(securityCard(FINDING), READ);

    expect(text(container.querySelector("#workboard-detail-tab-security"))).toBe("Security");
    const panel = expectDefined(
      container.querySelector("#workboard-detail-panel-security"),
      "security panel",
    );
    await waitForFast(() => expect(panel.querySelector("code")).not.toBeNull());
    expect([...panel.querySelectorAll(".workboard-security__finding dd")].map(text)).toEqual([
      "high",
      FINDING.rule,
      "Semgrep OSS",
    ]);
    const location = expectDefined(panel.querySelector("li a"), "location link");
    expect(location.getAttribute("href")).toBe("http://so.test/#/observations/13/show");
    expect(text(location)).toBe("server/webapp/db.py:832");
    expect(text(panel.querySelector("li span"))).toMatch(/^Open, first seen .+, last seen .+$/);
    expect(panel.querySelector('a[href="http://so.test/#/products/1/show"]')?.textContent).toBe(
      "Open in SecObserve",
    );
  });

  it("says when the group no longer fails the gate", async () => {
    const resolved = { ...FINDING, resolvedAt: 1 };
    const container = renderDrawer(securityCard(resolved), {
      ...READ,
      finding: resolved,
      observations: [],
    });

    const panel = expectDefined(
      container.querySelector("#workboard-detail-panel-security"),
      "security panel",
    );
    await waitForFast(() =>
      expect(text(panel)).toContain(
        "Resolved in SecObserve: nothing in this group fails the security gate.",
      ),
    );
  });

  it("does not call a finding resolved when the poll has no data for it", async () => {
    const container = renderDrawer(securityCard(FINDING), { ...READ, observations: [] });

    const panel = expectDefined(
      container.querySelector("#workboard-detail-panel-security"),
      "security panel",
    );
    await waitForFast(() => expect(text(panel)).toContain("No current SecObserve data"));
    expect(text(panel)).not.toContain("Resolved in SecObserve");
  });

  it("is absent on a card that follows no finding", () => {
    const container = renderDrawer(securityCard(undefined), READ);

    expect(container.querySelector("#workboard-detail-tab-security")).toBeNull();
    expect(container.querySelector("#workboard-detail-panel-security")).toBeNull();
  });
});

describe("Board security badge", () => {
  const VOICE_DIARY = { id: "voice-diary", total: 7, active: 7, archived: 0, byStatus: {} };

  function badge(summary: WorkboardSecuritySummary) {
    const client = createWorkboardTestClient({ "workboard.security.summary": summary });
    const container = document.createElement("div");
    disposers.push(render(() => BoardSecurityBadge({ client, board: VOICE_DIARY }), container));
    return container;
  }

  function summaryOf(board: WorkboardSecurityBoard): WorkboardSecuritySummary {
    return { enabled: true, polledAt: 1, boards: [board] };
  }

  it("names the blocking findings of a failing gate and links the product", async () => {
    const container = badge(
      summaryOf({
        boardId: "voice-diary",
        productName: "voice-diary",
        state: "onboarded",
        productUrl: "http://so.test/#/products/1/show",
        gate: "failed",
        counts: { critical: 0, high: 11, medium: 0, low: 0, none: 0, unknown: 0 },
        blocking: 11,
      }),
    );

    await waitForFast(() => expect(container.querySelector("a")).not.toBeNull());
    const link = expectDefined(container.querySelector("a"), "badge");
    expect(text(link)).toBe("Security gate failing: 11 blocking");
    expect(link.getAttribute("href")).toBe("http://so.test/#/products/1/show");
  });

  it("points a board without a product at the setup script", async () => {
    const container = badge(
      summaryOf({ boardId: "voice-diary", productName: "voice-diary", state: "not_onboarded" }),
    );

    await waitForFast(() => expect(container.querySelector("a")).not.toBeNull());
    const link = expectDefined(container.querySelector("a"), "badge");
    expect(text(link)).toBe("Not onboarded to SecObserve");
    expect(link.hasAttribute("href")).toBe(false);
    expect(link.title).toBe(
      "Not onboarded to SecObserve - run the Security stage of workboard-project-setup.sh",
    );
  });

  it("renders nothing while SecObserve is off", async () => {
    const container = badge({ enabled: false });

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(container.querySelector("a")).toBeNull();
  });
});

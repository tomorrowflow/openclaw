import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createWorkboardCard } from "../../lib/workboard/test/index-helpers.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";
import { mountPage } from "./workboard-page.test-support.ts";

const LIST = "workboard.cards.spec.list";
const GET = "workboard.cards.spec.get";
const COMMIT = "b".repeat(40);
const PRD = "docs/prd/contacts-sync.md";
const SCHEMA = "docs/issues/contacts-sync/01-schema.md";
const IMPORT = "docs/issues/contacts-sync/02-import.md";

const FILES: Record<string, string> = {
  [PRD]: "# Contacts sync\n\nKeep the address book in step.",
  [SCHEMA]: "# 01: Contact schema\n\n**Blocked by:** None (can start immediately)\n",
  [IMPORT]: [
    "# 02: Import from the phone",
    "",
    "**Blocked by:** 01",
    "",
    "- [ ] Imports 500 contacts in under a minute",
    "- [ ] Operator-run: import from a real phone, before merge, on preview",
    "Operator-run: the address book matches after a day, at merge, on test",
  ].join("\n"),
};

function nodeTarget(boardId = "glovebox") {
  return {
    boardId,
    target: {
      kind: "node-claude" as const,
      nodeId: "mac-factory",
      repoPath: "/repo",
      worktreesRoot: "/wt",
      hostRepoPath: "/host",
    },
  };
}

function specCard(): WorkboardCard {
  return createWorkboardCard({
    id: "spec-1",
    title: "GLB-4.00 Contacts sync",
    kind: "spec",
    status: "review",
    release: 4,
    seq: 0,
    metadata: { automation: { ...nodeTarget(), summary: "Wrote the PRD and two tickets." } },
    pullRequestUrl: "https://github.com/example/glovebox/pull/111",
    rounds: [
      {
        round: 0,
        changes: {
          from: "a".repeat(40),
          to: COMMIT,
          files: [],
          totals: { files: 3, added: 0, deleted: 0 },
        },
      },
    ],
  });
}

const otherCard = (id: string, overrides: Partial<WorkboardCard>, boardId = "glovebox") =>
  createWorkboardCard({ id, metadata: { automation: { boardId } }, ...overrides });

function specPage(paths: string[], cards: WorkboardCard[] = []) {
  const page = mountPage({ boardId: "glovebox" });
  const fallback = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation(async (method, params) => {
    const input = (params ?? {}) as Record<string, unknown>;
    if (method === LIST) {
      return { committed: { state: "available", rounds: [{ round: 0, commit: COMMIT, paths }] } };
    }
    if (method === GET) {
      return { markdown: FILES[String(input.path)] };
    }
    return fallback(method, params);
  });
  page.cards([specCard(), ...cards]);
  page.workboard.state.detailCardId = "spec-1";
  page.workboard.state.detailTab = "spec";
  page.fixture.connection.connected = true;
  page.fixture.notify();
  const panel = () => page.container.querySelector("#workboard-detail-panel-spec:not([hidden])");
  const text = (element: Element | null | undefined) =>
    element?.textContent?.replace(/\s+/g, " ").trim();
  return {
    ...page,
    panel,
    rows: () =>
      [...(panel()?.querySelectorAll<HTMLElement>("[data-spec-ticket]") ?? [])].map((row) => ({
        number: text(row.querySelector(".workboard-spec__ticket-number")),
        title: text(row.querySelector(".workboard-spec__ticket-title")),
        status: text(
          row.querySelector(".workboard-spec__ticket-status") ??
            row.querySelector(".workboard-spec__ticket-card"),
        ),
        card: text(row.querySelector(".workboard-detail__card-link")),
        blockedBy: text(row.querySelector(".workboard-spec__ticket-meta")),
        operatorRun: [...row.querySelectorAll(".workboard-spec__operator-run li")].map(text),
      })),
    warning: () => text(panel()?.querySelector(".workboard-spec__warning")),
  };
}

it("lists each ticket file with its blockers, operator-run checks, and the card drafted from it", async () => {
  const page = specPage(
    [SCHEMA, IMPORT, PRD],
    [
      otherCard("drafted-1", {
        title: "GLB-4.01 Contact schema",
        release: 4,
        seq: 1,
        status: "running",
      }),
      otherCard("old-release", {
        title: "GLB-3.02 Old import",
        release: 3,
        seq: 2,
        status: "done",
      }),
      otherCard("other-board", { title: "LIN-4.02 Other", release: 4, seq: 2 }, "lindra"),
    ],
  );

  await vi.waitFor(() =>
    expect(page.rows()).toEqual([
      {
        number: "01",
        title: "Contact schema",
        status: "Running",
        card: "GLB-4.01 Contact schema",
        blockedBy: "Blocked by: None (can start immediately)",
        operatorRun: [],
      },
      {
        number: "02",
        title: "Import from the phone",
        status: "Not drafted",
        card: undefined,
        blockedBy: "Blocked by: 01",
        operatorRun: [
          "Operator-run: import from a real phone, before merge, on preview",
          "Operator-run: the address book matches after a day, at merge, on test",
        ],
      },
    ]),
  );
  expect(page.container.querySelector("#workboard-detail-tab-spec")?.textContent).toBe("Spec");
  expect(page.warning()).toBeUndefined();
  expect(page.request).toHaveBeenCalledWith(LIST, { id: "spec-1", live: true });
  expect(page.request).toHaveBeenCalledWith(GET, { id: "spec-1", round: 0, path: PRD });
  expect(page.panel()?.querySelector(".workboard-card__pull-request")?.textContent).toContain(
    "111",
  );

  expectDefined(
    page
      .panel()
      ?.querySelector<HTMLButtonElement>("[data-spec-ticket='01'] .workboard-detail__card-link"),
    "drafted card link",
  ).click();
  await vi.waitFor(() => expect(page.workboard.state.detailCardId).toBe("drafted-1"));
});

it("warns that no cards can be drafted from a spec with a PRD and no ticket files", async () => {
  const page = specPage([PRD]);

  await vi.waitFor(() =>
    expect(page.warning()).toBe("No ticket files: cards cannot be drafted from this spec"),
  );
  expect(page.rows()).toEqual([]);
  await vi.waitFor(() =>
    expect(
      page.panel()?.querySelector(".workboard-spec__file [data-test-markdown]")?.textContent,
    ).toContain("Keep the address book in step."),
  );
});

it("offers no Spec tab on a card that is not a spec, and never lists spec files for it", async () => {
  const page = mountPage();
  page.cards([
    createWorkboardCard({
      id: "card-1",
      status: "review",
      metadata: { automation: nodeTarget("default") },
    }),
  ]);
  page.workboard.state.detailCardId = "card-1";
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await vi.waitFor(() =>
    expect(page.container.querySelector("#workboard-detail-tab-overview")).not.toBeNull(),
  );
  expect(page.container.querySelector("#workboard-detail-tab-spec")).toBeNull();
  expect(page.request.mock.calls.filter(([method]) => method === LIST)).toEqual([]);
});

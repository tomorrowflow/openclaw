import { expect, it } from "vitest";
import { parseSpecTicket } from "./spec-tickets.ts";

it("reads the title after a ticket number joined by a colon, a middle dot, a period, or a hyphen", () => {
  for (const heading of [
    "# 03: Tide tables",
    "# 03 · Tide tables",
    "# 03. Tide tables",
    "# 03 - Tide tables",
  ]) {
    expect(parseSpecTicket(heading).title).toBe("Tide tables");
  }
  expect(parseSpecTicket("# 03 · Harbour: tide tables").title).toBe("Harbour: tide tables");
});

it("reads blockers from a Blocked by section's bullets when no Blocked by line exists", () => {
  const markdown = [
    "# 04 · Mooring fees",
    "",
    "## Blocked by",
    "",
    "- [01 · Harbour map](./01-harbour-map.md)",
    "- [02 · **Berth** list](./02-berth-list.md)",
    "",
    "## Acceptance criteria",
    "",
    "- [ ] Fees show per berth",
  ].join("\n");

  expect(parseSpecTicket(markdown).blockedBy).toBe("01 · Harbour map, 02 · Berth list");
});

it("prefers the Blocked by line and reads no blockers from a section without bullets", () => {
  expect(
    parseSpecTicket("**Blocked by:** 01\n\n## Blocked by\n\n- 02 · Berth list\n").blockedBy,
  ).toBe("01");
  expect(parseSpecTicket("## Blocked by\n\nNone, can start now.\n").blockedBy).toBeUndefined();
});

it("reads Operator-run checks written with a colon or a comma, without bold markers", () => {
  const markdown = [
    "- [ ] Operator-run, at merge: the harbour master checks the **real** tide gauge",
    "**Operator-run: 2 · Night lights (at merge).** Switch the lights off and on",
    "- `Operator-run` items are checks no node can do",
    "Every item is operator-run; none runs on a node.",
  ].join("\n");

  expect(parseSpecTicket(markdown).operatorRun).toEqual([
    "at merge: the harbour master checks the real tide gauge",
    "2 · Night lights (at merge). Switch the lights off and on",
  ]);
});

import type { WorkboardCard } from "@openclaw/workboard-contract";
import { describe, expect, it } from "vitest";
import type { SecObserveObservation } from "./secobserve.js";
import { groupSecurityObservations } from "./secobserve.js";
import { reconcileSecurityBoard, type SecurityAction } from "./security-reconcile.js";
import { VOICE_DIARY_PRODUCT } from "./test/secobserve.js";

const UI = "http://so.test:5173";
const NOW = Date.UTC(2026, 11, 4, 12);

function observation(
  id: number,
  rule: string,
  location: string,
  severity: SecObserveObservation["severity"] = "high",
): SecObserveObservation {
  return {
    id,
    rule,
    scanner: "Semgrep OSS",
    severity,
    status: "Open",
    location,
    firstSeen: "2026-12-04T17:07:31+01:00",
    lastSeen: "2026-12-04T17:07:31+01:00",
  };
}

function card(id: string, title: string, automation?: WorkboardCard["metadata"]): WorkboardCard {
  return {
    id,
    title,
    status: "triage",
    priority: "normal",
    labels: [],
    position: 1,
    createdAt: 1,
    updatedAt: 1,
    ...(automation ? { metadata: automation } : {}),
  };
}

function applyActions(cards: WorkboardCard[], actions: SecurityAction[]): string[] {
  const comments: string[] = [];
  for (const action of actions) {
    if (action.kind === "create") {
      const input = action.input as { title: string; metadata: WorkboardCard["metadata"] };
      cards.push(card(`card-${cards.length}`, input.title, input.metadata));
    } else {
      comments.push(`${action.cardId}: ${action.body}`);
      const target = cards.find((entry) => entry.id === action.cardId);
      if (target) {
        target.metadata = { automation: { security: action.finding } };
      }
    }
  }
  return comments;
}

function poll(cards: WorkboardCard[], observations: SecObserveObservation[], now = NOW) {
  const actions = reconcileSecurityBoard({
    boardId: "voice-diary",
    product: VOICE_DIARY_PRODUCT,
    groups: groupSecurityObservations("voice-diary", observations),
    cards,
    uiUrl: UI,
    now,
  });
  return { actions, comments: applyActions(cards, actions) };
}

const SQL = "python.sqlalchemy.security.sqlalchemy-execute-raw-query";
const ROOT = "dockerfile.security.missing-user.missing-user";

describe("reconcileSecurityBoard", () => {
  it("creates one triage card per group, numbered after the board's highest SEC card", () => {
    const cards = [card("a", "[SEC-01] Pin the base image"), card("b", "VD-1.04 [SEC-02] Rotate")];
    const { actions } = poll(cards, [
      observation(13, SQL, "server/webapp/db.py:832"),
      observation(14, SQL, "server/webapp/db.py:1532"),
      observation(9, ROOT, "server/voxtral-gate/Dockerfile:7"),
    ]);

    expect(actions.map((action) => action.kind)).toEqual(["create", "create"]);
    const inputs = actions.flatMap((action) => (action.kind === "create" ? [action.input] : []));
    expect(inputs.map((input) => input.title)).toEqual([`[SEC-03] ${ROOT}`, `[SEC-04] ${SQL}`]);
    const sql = inputs.find((input) => String(input.title).endsWith(SQL));
    expect(sql).toMatchObject({
      boardId: "voice-diary",
      status: "triage",
      kind: "security",
      labels: ["security"],
      idempotencyKey: expect.stringMatching(/^sec:voice-diary:[0-9a-f]{12}$/),
    });
    expect(sql?.notes).toContain("**Severity:** high");
    expect(sql?.notes).toContain("**Scanner:** Semgrep OSS");
    expect(sql?.notes).toContain(`**Product:** [voice-diary](${UI}/#/products/1/show)`);
    expect(sql?.notes).toContain(
      `- \`server/webapp/db.py:1532\` ([observation 14](${UI}/#/observations/14/show))`,
    );
    expect(sql?.notes).toContain(
      `- \`server/webapp/db.py:832\` ([observation 13](${UI}/#/observations/13/show))`,
    );
    expect(sql?.metadata).toEqual({
      automation: {
        security: expect.objectContaining({ key: sql?.idempotencyKey, productId: 1, rule: SQL }),
      },
    });
  });

  it("does nothing on a repeated poll with the same findings", () => {
    const cards: WorkboardCard[] = [];
    const findings = [observation(13, SQL, "server/webapp/db.py:832")];
    poll(cards, findings);

    expect(poll(cards, findings).actions).toEqual([]);
    expect(cards).toHaveLength(1);
  });

  it("comments once when the group's locations change", () => {
    const cards: WorkboardCard[] = [];
    poll(cards, [observation(13, SQL, "server/webapp/db.py:832")]);
    const moved = [
      observation(13, SQL, "server/webapp/db.py:832"),
      observation(15, SQL, "server/webapp/db.py:1625"),
    ];

    const { comments } = poll(cards, moved);
    expect(comments).toEqual([
      `card-0: Locations failing the security gate changed in SecObserve (2):\n- \`server/webapp/db.py:1625\` ([observation 15](${UI}/#/observations/15/show))\n- \`server/webapp/db.py:832\` ([observation 13](${UI}/#/observations/13/show))`,
    ]);
    expect(poll(cards, moved).actions).toEqual([]);
  });

  it("comments once when the group resolves, and again when it fails the gate again", () => {
    const cards: WorkboardCard[] = [];
    const findings = [observation(13, SQL, "server/webapp/db.py:832")];
    poll(cards, findings);

    expect(poll(cards, []).comments).toEqual([
      "card-0: Resolved in SecObserve at 2026-12-04T12:00:00.000Z: no observation in this group fails the security gate any more.",
    ]);
    expect(poll(cards, [], NOW + 1).actions).toEqual([]);

    const { actions, comments } = poll(cards, findings, NOW + 2);
    expect(actions.map((action) => action.kind)).toEqual(["comment"]);
    expect(comments[0]).toMatch(/^card-0: Failing the security gate again in SecObserve \(1\):/);
    expect(cards[0]?.metadata?.automation?.security?.resolvedAt).toBeUndefined();
    expect(poll(cards, findings, NOW + 3).actions).toEqual([]);
  });

  it("leaves other products' security cards and plain cards alone", () => {
    const other = card("x", "[SEC-07] Elsewhere", {
      automation: {
        security: {
          key: "sec:openclaw:0123456789ab",
          productId: 2,
          scanner: "Trivy",
          rule: "root",
          severity: "high",
          locationsDigest: "d",
        },
      },
    });
    const cards = [other, card("y", "A plain card")];

    const { actions } = poll(cards, [observation(13, SQL, "server/webapp/db.py:832")]);
    expect(actions).toEqual([
      expect.objectContaining({
        kind: "create",
        input: expect.objectContaining({ title: `[SEC-08] ${SQL}` }),
      }),
    ]);
  });

  it("keeps a long rule title within the card title limit", () => {
    const rule = `trivy.${"x".repeat(240)}`;
    const { actions } = poll([], [observation(13, rule, "server/Dockerfile:1")]);
    const title = actions[0]?.kind === "create" ? String(actions[0].input.title) : "";
    expect(title).toHaveLength(180);
    expect(title).toMatch(/^\[SEC-01\] trivy\.x+…$/);
  });

  it("stays quiet when an edit only moves a finding's line", () => {
    const cards: WorkboardCard[] = [];
    poll(cards, [observation(13, SQL, "server/webapp/db.py:832")]);

    expect(poll(cards, [observation(13, SQL, "server/webapp/db.py:840")]).actions).toEqual([]);
  });

  it("creates no card when nothing fails the gate", () => {
    expect(poll([], []).actions).toEqual([]);
  });
});

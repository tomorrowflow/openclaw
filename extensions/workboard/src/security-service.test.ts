import { describe, expect, it } from "vitest";
import {
  createWorkboardSecurityService,
  registerWorkboardSecurityMethods,
} from "./security-service.js";
import { createGatewayMethodCapture } from "./test/gateway-method-capture.js";
import { fakeSecObserveFetch, secObserveFixture } from "./test/secobserve.js";
import { createWorkboardSqliteTestStore } from "./test/sqlite-store.js";

const CONFIG = { apiUrl: "http://so.test", uiUrl: "http://so.test:5173", productOverrides: {} };

async function setup(routes: Record<string, unknown>) {
  const store = createWorkboardSqliteTestStore();
  await store.upsertBoard({ id: "voice-diary" });
  await store.upsertBoard({ id: "website" });
  await store.create({ boardId: "voice-diary", title: "[SEC-01] Pin the base image" });
  await store.create({ boardId: "voice-diary", title: "[SEC-02] Rotate the webhook secret" });
  const { fetch } = fakeSecObserveFetch(routes);
  const security = createWorkboardSecurityService({
    store,
    config: CONFIG,
    token: () => "t0k",
    fetch,
  });
  const securityCards = async () =>
    (await store.list({ boardId: "voice-diary" })).filter(
      (card) => card.metadata?.automation?.security,
    );
  return { store, security, routes, securityCards };
}

const failing = () => ({
  "/api/products/": secObserveFixture("products.json"),
  "/api/observations/": secObserveFixture("observations-failing-gate.json"),
});

describe("Workboard security service", () => {
  it("files one triage card per gate-failing group, once, and never moves it", async () => {
    const { security, securityCards } = await setup(failing());

    await security.poll();
    const cards = await securityCards();
    expect(cards.map((card) => card.title)).toEqual([
      "[SEC-03] dockerfile.security.missing-user.missing-user",
      "[SEC-04] hashlib",
      "[SEC-05] Image user should not be 'root'",
      "[SEC-06] javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket",
      "[SEC-07] python.sqlalchemy.security.sqlalchemy-execute-raw-query.sqlalchemy-execute-raw-query",
    ]);
    for (const card of cards) {
      expect(card).toMatchObject({ status: "triage", kind: "security", labels: ["security"] });
      expect(card.agentId).toBeUndefined();
      expect(card.metadata?.automation?.idempotencyKey).toBe(
        card.metadata?.automation?.security?.key,
      );
    }

    await security.poll();
    const again = await securityCards();
    expect(again.map((card) => [card.id, card.updatedAt])).toEqual(
      cards.map((card) => [card.id, card.updatedAt]),
    );
  });

  it("comments once when a group resolves and leaves the card's status alone", async () => {
    const { security, routes, securityCards } = await setup(failing());
    await security.poll();
    routes["/api/observations/"] = secObserveFixture("observations-resolved.json");

    await security.poll();
    await security.poll();
    const cards = await securityCards();
    expect(cards).toHaveLength(5);
    for (const card of cards) {
      expect(card.status).toBe("triage");
      expect(card.metadata?.comments?.map((comment) => comment.body)).toEqual([
        expect.stringMatching(/^Resolved in SecObserve at \d{4}-\d\d-\d\dT/),
      ]);
    }
  });

  it("leaves security cards alone while the product's gate is disabled", async () => {
    const { security, routes, securityCards } = await setup(failing());
    await security.poll();
    const products = secObserveFixture("products.json") as {
      results: Array<Record<string, unknown>>;
    };
    products.results[0]!.security_gate_passed = null;
    routes["/api/products/"] = products;
    routes["/api/observations/"] = secObserveFixture("observations-resolved.json");

    await security.poll();
    expect((await securityCards()).flatMap((card) => card.metadata?.comments ?? [])).toEqual([]);
    expect(security.summary()).toMatchObject({
      boards: expect.arrayContaining([
        expect.objectContaining({ boardId: "voice-diary", gate: "disabled" }),
      ]),
    });
  });

  it("treats a failed read as unknown, never as a resolution", async () => {
    const { security, routes, securityCards } = await setup(failing());
    await security.poll();
    delete routes["/api/observations/"];

    await security.poll();
    expect((await securityCards()).flatMap((card) => card.metadata?.comments ?? [])).toEqual([]);
    expect(security.summary()).toMatchObject({
      boards: [
        {
          boardId: "voice-diary",
          state: "error",
          error: "SecObserve GET /api/observations/ failed: HTTP 404",
        },
        expect.objectContaining({ boardId: "default" }),
        expect.objectContaining({ boardId: "website" }),
      ],
    });
  });

  it("serves the summary worst first and a card's group through Gateway methods", async () => {
    const { store, security, securityCards } = await setup(failing());
    const { api, invoke } = createGatewayMethodCapture();
    registerWorkboardSecurityMethods({ api, store, security });
    await security.poll();

    const summary = await invoke("workboard.security.summary", {});
    expect(summary.mock.calls[0]?.[1]).toEqual({
      enabled: true,
      polledAt: expect.any(Number),
      boards: [
        {
          boardId: "voice-diary",
          productName: "voice-diary",
          state: "onboarded",
          productUrl: "http://so.test:5173/#/products/1/show",
          gate: "failed",
          counts: { critical: 0, high: 11, medium: 32, low: 2287, none: 0, unknown: 0 },
          blocking: 11,
        },
        { boardId: "default", productName: "default", state: "not_onboarded" },
        { boardId: "website", productName: "website", state: "not_onboarded" },
      ],
    });

    const sql = (await securityCards()).find((card) => card.title.endsWith("raw-query"));
    const read = await invoke("workboard.security.card", { id: sql?.id });
    expect(read.mock.calls[0]?.[1]).toMatchObject({
      finding: { productId: 1, scanner: "Semgrep OSS", severity: "high" },
      productUrl: "http://so.test:5173/#/products/1/show",
      observations: expect.arrayContaining([
        {
          id: 13,
          url: "http://so.test:5173/#/observations/13/show",
          location: "server/webapp/db.py:832",
          sourceUrl:
            "https://github.com/tomorrowflow/voice-diary/blob/main/main/server/webapp/db.py#L832-L834",
          severity: "high",
          status: "Open",
          firstSeen: "2026-12-04T17:07:31.432523+01:00",
          lastSeen: "2026-12-04T17:07:31.432024+01:00",
        },
      ]),
    });
    expect(read.mock.calls[0]?.[1].observations).toHaveLength(5);
  });

  it("is off without a config block", async () => {
    const store = createWorkboardSqliteTestStore();
    const { fetch, requests } = fakeSecObserveFetch({});
    const security = createWorkboardSecurityService({
      store,
      config: undefined,
      token: () => "t0k",
      fetch,
    });

    await security.poll();
    expect(requests).toEqual([]);
    expect(security.summary()).toEqual({ enabled: false });
  });
});

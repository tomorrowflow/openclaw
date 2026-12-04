import { describe, expect, it } from "vitest";
import {
  createSecObserveClient,
  groupSecurityObservations,
  parseSecObserveConfig,
} from "./secobserve.js";
import { fakeSecObserveFetch, secObserveFixture, VOICE_DIARY_PRODUCT } from "./test/secobserve.js";

describe("SecObserve client", () => {
  it("reads the exactly named product and its gate-failing observations on the default branch", async () => {
    const { fetch, requests } = fakeSecObserveFetch({
      "/api/products/": secObserveFixture("products.json"),
      "/api/observations/": secObserveFixture("observations-failing-gate.json"),
    });
    const client = createSecObserveClient({ apiUrl: "http://so.test", token: "t0k", fetch });

    expect(await client.product("voice-diary")).toEqual(VOICE_DIARY_PRODUCT);
    expect(await client.product("voice")).toBeUndefined();

    const observations = await client.failingObservations(VOICE_DIARY_PRODUCT);
    expect(observations).toHaveLength(11);
    expect(observations[0]).toEqual({
      id: 8,
      rule: "javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket",
      scanner: "Semgrep OSS",
      severity: "high",
      status: "Open",
      location: "ios/Tests/ServerURLValidatorTests.swift:33",
      sourceUrl:
        "https://github.com/tomorrowflow/voice-diary/blob/main/main/ios/Tests/ServerURLValidatorTests.swift#L33",
      firstSeen: "2026-12-04T17:07:31.408126+01:00",
      lastSeen: "2026-12-04T17:07:31.407687+01:00",
    });
    expect(Object.fromEntries(requests.at(-1)?.url.searchParams ?? [])).toMatchObject({
      product: "1",
      branch_name: "main",
      fails_security_gate: "true",
      page_size: "100",
    });
    expect(requests.map((request) => request.authorization)).toEqual(
      requests.map(() => "APIToken t0k"),
    );
  });

  it("names the request that failed", async () => {
    const client = createSecObserveClient({
      apiUrl: "http://so.test",
      token: "t",
      fetch: fakeSecObserveFetch({}).fetch,
    });
    await expect(client.product("voice-diary")).rejects.toThrow(
      "SecObserve GET /api/products/ failed: HTTP 404",
    );
  });

  it("groups observations by product, scanner without its version, and rule", async () => {
    const client = createSecObserveClient({
      apiUrl: "http://so.test",
      token: "t",
      fetch: fakeSecObserveFetch({
        "/api/observations/": secObserveFixture("observations-failing-gate.json"),
      }).fetch,
    });
    const groups = groupSecurityObservations(
      "voice-diary",
      await client.failingObservations(VOICE_DIARY_PRODUCT),
    );

    expect(
      groups
        .map((group) => `${group.scanner} | ${group.rule} | ${group.observations.length}`)
        .toSorted(),
    ).toEqual([
      "Bandit | hashlib | 1",
      "Semgrep OSS | dockerfile.security.missing-user.missing-user | 2",
      "Semgrep OSS | javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket | 1",
      "Semgrep OSS | python.sqlalchemy.security.sqlalchemy-execute-raw-query.sqlalchemy-execute-raw-query | 5",
      "Trivy | Image user should not be 'root' | 2",
    ]);
    expect(groups.map((group) => group.key)).toEqual(
      groups.map(() => expect.stringMatching(/^sec:voice-diary:[0-9a-f]{12}$/)),
    );
  });

  it("reads the config block and treats an absent one as off", () => {
    expect(parseSecObserveConfig({})).toBeUndefined();
    expect(
      parseSecObserveConfig({
        security: {
          secobserve: {
            apiUrl: "http://so.test/",
            uiUrl: "http://so.test:5173/",
            token: { source: "env", provider: "default", id: "SO_TOKEN" },
            productOverrides: { factory: "openclaw" },
          },
        },
      }),
    ).toEqual({
      apiUrl: "http://so.test",
      uiUrl: "http://so.test:5173",
      productOverrides: { factory: "openclaw" },
    });
  });
});

import { describe, expect, it, vi } from "vitest";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as harness from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();

async function runWithReply(params: {
  failOnEmptyReply?: boolean;
  disposition: "empty" | "silent";
  payloads?: unknown[];
}) {
  const { resolveCronPayloadOutcome } =
    await vi.importActual<typeof import("./helpers.js")>("./helpers.js");
  harness.resolveCronPayloadOutcomeMock.mockImplementation(resolveCronPayloadOutcome);
  harness.runWithModelFallbackMock.mockResolvedValueOnce({
    result: {
      result: {
        payloads: params.payloads ?? [],
        meta: { terminalReply: { disposition: params.disposition } },
      },
    },
    provider: "anthropic",
    model: "claude-opus-4-8",
    attempts: [],
  });
  return await runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({
      job: makeIsolatedAgentJobFixture({
        payload: {
          kind: "agentTurn",
          message: "test",
          ...(params.failOnEmptyReply === undefined
            ? {}
            : { failOnEmptyReply: params.failOnEmptyReply }),
        },
      }),
    }),
  );
}

describe("runCronIsolatedAgentTurn - failOnEmptyReply", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("fails an opted-in run that ends with an empty reply", async () => {
    const result = await runWithReply({ failOnEmptyReply: true, disposition: "empty" });

    expect(result.status).toBe("error");
    expect(result.error).toBe("The run ended with an empty reply.");
  });

  it("keeps an opted-in run that replied NO_REPLY successful", async () => {
    const result = await runWithReply({ failOnEmptyReply: true, disposition: "silent" });

    expect(result.status).toBe("ok");
    expect(result.error).toBeUndefined();
  });

  it.each([undefined, false])(
    "keeps an empty reply successful when the job does not opt in (%s)",
    async (failOnEmptyReply) => {
      const result = await runWithReply({ failOnEmptyReply, disposition: "empty" });

      expect(result.status).toBe("ok");
      expect(result.error).toBeUndefined();
    },
  );
});

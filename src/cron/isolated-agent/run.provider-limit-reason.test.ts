// Cron run tests cover a provider usage limit reaching the run history as rate_limit.
import { describe, expect, it, vi } from "vitest";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as harness from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await harness.loadRunCronIsolatedAgentTurn();
const runTurn = () =>
  runCronIsolatedAgentTurn(makeIsolatedAgentParamsFixture({ job: makeIsolatedAgentJobFixture() }));

const USAGE_LIMIT =
  "Codex reported a usage or quota limit. You've hit your usage limit. Try again at 7:19 PM.";

describe("runCronIsolatedAgentTurn - provider usage limit", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("reports the limit, not the tool warning, when it stops a turn after tools ran", async () => {
    const { resolveCronPayloadOutcome } =
      await vi.importActual<typeof import("./helpers.js")>("./helpers.js");
    harness.resolveCronPayloadOutcomeMock.mockImplementation(resolveCronPayloadOutcome);
    harness.runWithModelFallbackMock.mockResolvedValueOnce({
      result: {
        result: {
          payloads: [
            setReplyPayloadMetadata(
              { text: "⚠️ Skill Read failed", isError: true },
              { toolErrorWarning: { toolName: "skills_read" } },
            ),
          ],
          meta: { error: { kind: "retry_limit", message: USAGE_LIMIT } },
        },
      },
      provider: "openai",
      model: "gpt-6.2-sol",
      attempts: [],
    });

    const result = await runTurn();

    expect(result).toMatchObject({ status: "error", error: expect.stringContaining(USAGE_LIMIT) });
    expect(resolveCronRunErrorReason(result.error, "openai", result.errorClassification)).toBe(
      "rate_limit",
    );
  });
});

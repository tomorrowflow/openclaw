import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it } from "vitest";
import { gatewayModelAccounts } from "./node-ticket-accounts.js";

const HOUR = 60 * 60 * 1000;
const FABLE = "anthropic/claude-fable-5-2";
const SONNET = "anthropic/claude-sonnet-5-5";

it.each([
  { cooling: { "anthropic:work": 2 * HOUR }, reason: "rate_limit", free: { in: 0 } },
  {
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "rate_limit",
    free: { in: HOUR, reason: "rate_limit" },
  },
  {
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "overloaded",
    free: { in: HOUR, reason: "overloaded" },
  },
  {
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "rate_limit",
    cooldownModel: "claude-fable-5-2",
    model: SONNET,
    free: { in: 0 },
  },
  {
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "rate_limit",
    cooldownModel: "claude-fable-5-2",
    model: FABLE,
    free: { in: HOUR, reason: "rate_limit" },
  },
  ...[`${FABLE}@work`, `${FABLE}[1m]`, `${FABLE}[1m]@work`].map((model) => ({
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "rate_limit",
    cooldownModel: "claude-fable-5-2",
    model,
    free: { in: HOUR, reason: "rate_limit" },
  })),
  {
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "rate_limit",
    cooldownModel: "claude-fable-5-2[1m]",
    model: FABLE,
    free: { in: HOUR, reason: "rate_limit" },
  },
  {
    cooling: { "anthropic:work": 2 * HOUR, "anthropic:home": HOUR },
    reason: "rate_limit",
    cooldownModel: "claude-fable-5-2[1m]",
    model: `${SONNET}[1m]`,
    free: { in: 0 },
  },
])(
  "reads the agent's Claude accounts from its auth store ($reason on $cooldownModel, asking for $model)",
  async (row) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const now = Date.parse("2026-11-28T12:00:00Z");
      const agentDir = state.agentDir("dev");
      const config: OpenClawConfig = {
        agents: { entries: { dev: { agentDir } } },
        plugins: { enabled: false },
      };
      await state.writeConfig(config);
      await state.writeAuthProfiles(
        {
          version: 1,
          profiles: {
            "anthropic:work": { type: "token", provider: "anthropic", token: "synthetic-work" },
            "anthropic:home": { type: "token", provider: "anthropic", token: "synthetic-home" },
          },
          order: { anthropic: ["anthropic:work", "anthropic:home"] },
          usageStats: Object.fromEntries(
            Object.entries(row.cooling).map(([id, ms]) => [
              id,
              {
                cooldownUntil: now + ms,
                cooldownReason: row.reason,
                ...(row.cooldownModel ? { cooldownModel: row.cooldownModel } : {}),
              },
            ]),
          ),
        },
        "dev",
      );

      expect(await gatewayModelAccounts.accountFreeAt(config, "dev", now, row.model)).toEqual({
        at: now + row.free.in,
        ...(row.free.reason ? { reason: row.free.reason } : {}),
      });
    });
  },
);

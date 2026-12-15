import type { WorkboardCard } from "@openclaw/workboard-contract";
import { resolveSessionAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { parseProviderUsageLimit } from "openclaw/plugin-sdk/provider-usage-limit";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { workboardSessionKeyForCard } from "./session-link.js";

// Node tickets run Claude CLI, whose subscription logins are Anthropic auth profiles.
const NODE_TICKET_AUTH_PROVIDER = "anthropic";

/** When the Gateway can next run an agent's turn on one of its model accounts. */
export type WorkboardModelAccounts = {
  /**
   * `now` when the agent has a Claude account outside cooldown, the soonest
   * cooldown end when all of them cool down, or undefined when it has none.
   */
  accountFreeAt(config: OpenClawConfig, agentId: string, now: number): Promise<number | undefined>;
};

const loadAuthRuntime = createLazyRuntimeModule(async () => {
  const [agentRuntime, agentScope] = await Promise.all([
    import("openclaw/plugin-sdk/agent-runtime"),
    import("openclaw/plugin-sdk/agent-scope-runtime"),
  ]);
  return { ...agentRuntime, resolveAgentDir: agentScope.resolveAgentDir };
});

/**
 * Reads the agent's Anthropic accounts in the Gateway's own order. A usage
 * limit cools the account that hit it down until the reset, so another
 * account outside cooldown is the one the next turn runs on.
 */
export const gatewayModelAccounts: WorkboardModelAccounts = {
  async accountFreeAt(config, agentId, now) {
    const {
      loadAuthProfileStoreForRuntimeAsync,
      resolveAgentDir,
      resolveAuthProfileOrder,
      resolveProfileUnusableUntilForDisplay,
    } = await loadAuthRuntime();
    const store = await loadAuthProfileStoreForRuntimeAsync(resolveAgentDir(config, agentId), {
      readOnly: true,
      config,
      externalCli: { mode: "none" },
    });
    const ends = resolveAuthProfileOrder({
      cfg: config,
      store,
      provider: NODE_TICKET_AUTH_PROVIDER,
      readinessMode: "read-only",
    }).map((profileId) => resolveProfileUnusableUntilForDisplay(store, profileId) ?? 0);
    return ends.length === 0 ? undefined : Math.max(now, Math.min(...ends));
  },
};

/**
 * Whether the run before the card's last one also hit a usage limit that has
 * not reset. Its retry already went to whatever account the Gateway picked
 * and failed again, so another start would only repeat that failure.
 */
function limitedTwice(card: WorkboardCard, now: number): boolean {
  const previous = card.metadata?.attempts?.at(-2);
  const resetsAt =
    previous?.error && previous.endedAt !== undefined
      ? parseProviderUsageLimit(previous.error, previous.endedAt)?.resetsAt
      : undefined;
  return resetsAt !== undefined && resetsAt > now;
}

/** A node ticket held until its agent's Claude accounts reset. */
export type NodeUsageLimitHold = { agentId: string; resetsAt: number };

/**
 * The node tickets among `candidates` that wait for their agent's Claude
 * accounts, on whichever node they run. An agent is held until its accounts
 * leave cooldown and the resets its queued tickets name (from `cards`) pass.
 * A ticket whose agent has an account outside cooldown starts on it, unless
 * a queued ticket's retry on that account hit the limit again.
 */
export async function nodeUsageLimitHolds(
  cards: readonly WorkboardCard[],
  candidates: readonly WorkboardCard[],
  now: number,
  accounts: WorkboardModelAccounts,
  assertOwnerCurrent: (() => void) | undefined,
): Promise<Map<string, NodeUsageLimitHold>> {
  if (candidates.length === 0) {
    return new Map();
  }
  const config = await captureRuntimeConfigAsyncReader({ assertCurrent: assertOwnerCurrent })();
  const agentOf = (card: WorkboardCard) =>
    resolveSessionAgentId({ config, sessionKey: workboardSessionKeyForCard(card) });
  const named = new Map<string, { resetsAt: number; limitedTwice: number }>();
  for (const card of cards) {
    const resetsAt = card.startRequest?.usageLimitResetsAt;
    if (resetsAt === undefined || resetsAt <= now || card.metadata?.archivedAt) {
      continue;
    }
    const agentId = agentOf(card);
    const entry = named.get(agentId) ?? { resetsAt: 0, limitedTwice: 0 };
    named.set(agentId, {
      resetsAt: Math.max(entry.resetsAt, resetsAt),
      limitedTwice: limitedTwice(card, now)
        ? Math.max(entry.limitedTwice, resetsAt)
        : entry.limitedTwice,
    });
  }
  const until = new Map<string, number>();
  const holds = new Map<string, NodeUsageLimitHold>();
  for (const card of candidates) {
    const agentId = agentOf(card);
    if (!until.has(agentId)) {
      // An unreadable account store leaves the resets the queued tickets name.
      const freeAt = await accounts.accountFreeAt(config, agentId, now).catch(() => undefined);
      const reset = named.get(agentId);
      until.set(
        agentId,
        freeAt !== undefined && freeAt <= now
          ? (reset?.limitedTwice ?? 0)
          : Math.max(freeAt ?? 0, reset?.resetsAt ?? 0),
      );
    }
    const resetsAt = until.get(agentId) ?? 0;
    if (resetsAt > now) {
      holds.set(card.id, { agentId, resetsAt });
    }
  }
  return holds;
}

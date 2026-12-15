import type { WorkboardCard } from "@openclaw/workboard-contract";
import type { AuthProfileFailureReason } from "openclaw/plugin-sdk/agent-runtime";
import { resolveSessionAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { parseProviderUsageLimit } from "openclaw/plugin-sdk/provider-usage-limit";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { nodeTicketTarget } from "./node-ticket.js";
import { workboardSessionKeyForCard } from "./session-link.js";

// Node tickets run Claude CLI, whose subscription logins are Anthropic auth profiles.
const NODE_TICKET_AUTH_PROVIDER = "anthropic";

/**
 * When the agent next has a Claude account outside cooldown: `at` is `now`
 * while one is free, else the soonest cooldown end, with the reason the
 * accounts give for it.
 */
export type AccountFree = { at: number; reason?: AuthProfileFailureReason };

/** When the Gateway can next run an agent's turn on one of its model accounts. */
export type WorkboardModelAccounts = {
  /**
   * For `model` (`provider/model`), when given: a usage limit on another
   * model leaves the account free for it. Undefined when the agent has no
   * Claude account.
   */
  accountFreeAt(
    config: OpenClawConfig,
    agentId: string,
    now: number,
    model?: string,
  ): Promise<AccountFree | undefined>;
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
  async accountFreeAt(config, agentId, now, model) {
    const {
      isProfileInCooldown,
      loadAuthProfileStoreForRuntimeAsync,
      resolveAgentDir,
      resolveAuthProfileOrder,
      resolveProfilesUnavailableReason,
      resolveProfileUnusableUntilForDisplay,
    } = await loadAuthRuntime();
    const store = await loadAuthProfileStoreForRuntimeAsync(resolveAgentDir(config, agentId), {
      readOnly: true,
      config,
      externalCli: { mode: "none" },
    });
    const profileIds = resolveAuthProfileOrder({
      cfg: config,
      store,
      provider: NODE_TICKET_AUTH_PROVIDER,
      readinessMode: "read-only",
    });
    if (profileIds.length === 0) {
      return undefined;
    }
    // The auth store records a usage limit on the bare model id the CLI ran.
    const modelId = model?.slice(model.indexOf("/") + 1);
    if (profileIds.some((id) => !isProfileInCooldown(store, id, now, modelId))) {
      return { at: now };
    }
    const ends = profileIds.map((id) => resolveProfileUnusableUntilForDisplay(store, id) ?? now);
    const reason = resolveProfilesUnavailableReason({ store, profileIds, now });
    return { at: Math.max(now, Math.min(...ends)), ...(reason ? { reason } : {}) };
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

/**
 * A node ticket held until its agent's Claude accounts are free for its
 * model. Without `reason` the hold is a usage-limit reset a queued ticket
 * of the same agent and model names.
 */
export type NodeUsageLimitHold = {
  agentId: string;
  resetsAt: number;
  reason?: AuthProfileFailureReason;
};

/**
 * The node tickets among `candidates` that wait for their agent's Claude
 * accounts, on whichever node they run. A ticket is held until its agent's
 * accounts leave cooldown for its model and the resets queued tickets of the
 * same agent and model name (from `cards`) pass. A ticket whose agent has an
 * account free for its model starts on it, unless a queued ticket's retry on
 * that account hit the limit again.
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
  const scopeOf = (card: WorkboardCard) => {
    const agentId = resolveSessionAgentId({ config, sessionKey: workboardSessionKeyForCard(card) });
    const model = nodeTicketTarget(card)?.model;
    return { agentId, model, key: `${agentId}\n${model ?? ""}` };
  };
  const named = new Map<string, { resetsAt: number; limitedTwice: number }>();
  for (const card of cards) {
    const resetsAt = card.startRequest?.usageLimitResetsAt;
    if (resetsAt === undefined || resetsAt <= now || card.metadata?.archivedAt) {
      continue;
    }
    const { key } = scopeOf(card);
    const entry = named.get(key) ?? { resetsAt: 0, limitedTwice: 0 };
    named.set(key, {
      resetsAt: Math.max(entry.resetsAt, resetsAt),
      limitedTwice: limitedTwice(card, now)
        ? Math.max(entry.limitedTwice, resetsAt)
        : entry.limitedTwice,
    });
  }
  const scopes = new Map<string, Omit<NodeUsageLimitHold, "agentId">>();
  const holds = new Map<string, NodeUsageLimitHold>();
  for (const card of candidates) {
    const { agentId, model, key } = scopeOf(card);
    let hold = scopes.get(key);
    if (!hold) {
      // An unreadable account store leaves the resets the queued tickets name.
      const free = await accounts.accountFreeAt(config, agentId, now, model).catch(() => undefined);
      const reset = named.get(key);
      hold =
        free && free.at <= now
          ? { resetsAt: reset?.limitedTwice ?? 0 }
          : free && free.at > (reset?.resetsAt ?? 0)
            ? { resetsAt: free.at, ...(free.reason ? { reason: free.reason } : {}) }
            : { resetsAt: reset?.resetsAt ?? 0 };
      scopes.set(key, hold);
    }
    if (hold.resetsAt > now) {
      holds.set(card.id, { agentId, ...hold });
    }
  }
  return holds;
}

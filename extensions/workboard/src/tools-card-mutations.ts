import type { WorkboardCard } from "@openclaw/workboard-contract";
import { jsonResult, readStringParam } from "openclaw/plugin-sdk/core";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { asRecord, readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Type, type TProperties } from "typebox";
import { redactCard } from "./card-redaction.js";
import type { WorkboardMutationScope } from "./store-inputs.js";
import type { WorkboardStore } from "./store.js";

type WorkboardCardMutation = (
  id: string,
  record: Record<string, unknown>,
  scope: WorkboardMutationScope,
) => Promise<WorkboardCard>;

export function createWorkboardCardMutations(
  store: WorkboardStore,
  ownerId: string,
  runId: string | undefined,
) {
  const readParams = async (rawParams: unknown, requireClaim = false) => {
    const record = asRecord(rawParams);
    const id = readStringParam(record, "id", { required: true });
    const token = readStringValue(record.token);
    const card = await store.get(id);
    if (!card) {
      throw new Error(`card not found: ${id}`);
    }
    const claim = card.metadata?.claim;
    if (claim && claim.ownerId !== ownerId && !safeEqualSecret(token, claim.token)) {
      throw new Error(`card is claimed by ${claim.ownerId ?? "another agent"}.`);
    }
    if (requireClaim && !claim) {
      throw new Error("card must be claimed before lifecycle completion.");
    }
    return { record, id, scope: { ownerId, token, runId } };
  };
  const cardMutation =
    (mutate: WorkboardCardMutation, requireClaim = false) =>
    async (_toolCallId: string, rawParams: unknown) => {
      const { record, id, scope } = await readParams(rawParams, requireClaim);
      // Nest cards so their status cannot be mistaken for the tool result's status.
      return jsonResult({ card: redactCard(await mutate(id, record, scope)) });
    };
  return {
    readScopedCardToolParams: (rawParams: unknown) => readParams(rawParams),
    scopedCardMutation: cardMutation,
    claimedCardMutation: (mutate: WorkboardCardMutation) => cardMutation(mutate, true),
  };
}

const CARD_ID_FIELD = Type.String({
  description: "Workboard card id, or the card's key from its title, such as GLB-1.62.",
});

export function cardIdField() {
  return CARD_ID_FIELD;
}

/** The top-level parameters a tool takes as card ids. */
export function cardIdParams(parameters: unknown): string[] {
  const properties = asRecord(asRecord(parameters).properties);
  return Object.keys(properties).filter((key) => properties[key] === CARD_ID_FIELD);
}

const CARD_KEY = /^[a-z][a-z0-9]*-\d+(?:\.\d+)?$/i;

function titleKey(title: string): string | undefined {
  return /^\[([^\]\n]{1,40})\]/.exec(title)?.[1]?.toUpperCase();
}

/**
 * Agents copy a card's key (`GLB-1.62`) exactly but retype a 36-character id
 * with slips. A key-shaped card id parameter that names no card resolves
 * to the one card whose title leads with that key; anything else stays as sent.
 */
export async function resolveCardIdParams(
  store: WorkboardStore,
  keys: readonly string[],
  rawParams: unknown,
): Promise<unknown> {
  const record = asRecord(rawParams);
  let resolved: Record<string, unknown> | undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string" || !CARD_KEY.test(value.trim()) || (await store.get(value))) {
      continue;
    }
    const wanted = value.trim().toUpperCase();
    const matches = (await store.list()).filter((card) => titleKey(card.title) === wanted);
    if (matches.length > 1) {
      throw new Error(
        `card key ${value} names ${matches.length} cards (${matches.map((card) => card.id).join(", ")}); pass the card id.`,
      );
    }
    if (matches[0]) {
      resolved = { ...(resolved ?? record), [key]: matches[0].id };
    }
  }
  return resolved ?? rawParams;
}

export function claimTokenField(description = "Claim token returned by workboard_claim.") {
  return Type.Optional(Type.String({ description }));
}

export function strictObject<const Properties extends TProperties>(properties: Properties) {
  return Type.Object(properties, { additionalProperties: false });
}

export function workspaceField() {
  return Type.Optional(
    strictObject({
      kind: Type.String({ description: "scratch, dir, or worktree." }),
      path: Type.Optional(Type.String({ description: "Absolute dir/worktree path." })),
      branch: Type.Optional(
        Type.String({
          description:
            "Optional worktree source base ref. Re-dispatch reuses a retained checkout; use a new card for a different base ref.",
        }),
      ),
    }),
  );
}

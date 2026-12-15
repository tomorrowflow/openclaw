import type { WorkboardCard } from "@openclaw/workboard-contract";

const CARD_KEY = /^[a-z][a-z0-9]*-\d+(?:\.\d+)?$/i;

/** A card key such as `GLB-1.62`, as a board with an ID key numbers its cards. */
export function isCardKey(value: string): boolean {
  return CARD_KEY.test(value);
}

/** The key a card's title leads with, such as `GLB-1.62` in `[GLB-1.62] Fix the parser`. */
export function cardTitleKey(title: string): string | undefined {
  const key = /^\[([^\]\n]{1,40})\]/.exec(title)?.[1]?.toUpperCase();
  return key && CARD_KEY.test(key) ? key : undefined;
}

type WorkboardCardLookupResult =
  | { card: WorkboardCard; error?: undefined; reason?: undefined }
  | { card?: undefined; error: string; reason: "not_found" | "ambiguous" };

export function resolveWorkboardCardByIdOrPrefix(
  cards: readonly WorkboardCard[],
  id: string,
): WorkboardCardLookupResult {
  const exact = cards.find((card) => card.id === id);
  if (exact) {
    return { card: exact };
  }
  const matches = cards.filter((card) => card.id.startsWith(id));
  if (matches.length === 0) {
    return { error: `Card not found: ${id}`, reason: "not_found" };
  }
  if (matches.length > 1) {
    return {
      error: `Ambiguous card id prefix: ${id} (${matches.length} matches)`,
      reason: "ambiguous",
    };
  }
  const card = matches[0];
  return card ? { card } : { error: `Card not found: ${id}`, reason: "not_found" };
}

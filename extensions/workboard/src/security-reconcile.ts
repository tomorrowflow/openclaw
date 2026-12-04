import type { WorkboardCard, WorkboardSecurityFinding } from "@openclaw/workboard-contract";
import type { SecObserveProduct, SecurityGroup } from "./secobserve.js";
import type { WorkboardLinkedCreateInput } from "./store-inputs.js";

const MAX_LISTED_LOCATIONS = 40;

/**
 * One write a poll makes on a board: a new `triage` card for a group, or a
 * comment followed by the card's new `automation.security` record.
 */
export type SecurityAction =
  | { kind: "create"; input: WorkboardLinkedCreateInput }
  | { kind: "comment"; cardId: string; body: string; finding: WorkboardSecurityFinding };

export function secObserveProductUrl(uiUrl: string, productId: number): string {
  return `${uiUrl}/#/products/${productId}/show`;
}

export function secObserveObservationUrl(uiUrl: string, observationId: number): string {
  return `${uiUrl}/#/observations/${observationId}/show`;
}

function locationList(group: SecurityGroup, uiUrl: string): string {
  const lines = group.observations
    .slice(0, MAX_LISTED_LOCATIONS)
    .map(
      (observation) =>
        `- \`${observation.location}\` ([observation ${observation.id}](${secObserveObservationUrl(uiUrl, observation.id)}))`,
    );
  const more = group.observations.length - MAX_LISTED_LOCATIONS;
  return [...lines, ...(more > 0 ? [`- and ${more} more in SecObserve`] : [])].join("\n");
}

function findingOf(
  group: SecurityGroup,
  product: SecObserveProduct,
  resolvedAt?: number,
): WorkboardSecurityFinding {
  return {
    key: group.key,
    productId: product.id,
    scanner: group.scanner,
    rule: group.rule,
    severity: group.severity,
    locationsDigest: group.locationsDigest,
    ...(resolvedAt === undefined ? {} : { resolvedAt }),
  };
}

function nextSecNumber(cards: readonly WorkboardCard[]): number {
  let highest = 0;
  for (const card of cards) {
    for (const match of card.title.matchAll(/\[SEC-(\d+)\]/g)) {
      highest = Math.max(highest, Number(match[1]));
    }
  }
  return highest + 1;
}

/**
 * The writes that bring one board's security cards in line with its product's
 * gate-failing groups. Pure: SecObserve keeps every finding's state, and a card
 * only ever gets created or commented on, never moved.
 */
export function reconcileSecurityBoard(params: {
  boardId: string;
  product: SecObserveProduct;
  groups: readonly SecurityGroup[];
  /** Every card on the board, archived ones included. */
  cards: readonly WorkboardCard[];
  uiUrl: string;
  now: number;
}): SecurityAction[] {
  const { product, uiUrl } = params;
  const productUrl = secObserveProductUrl(uiUrl, product.id);
  const tracked = new Map<string, { cardId: string; finding: WorkboardSecurityFinding }>();
  for (const card of params.cards) {
    const finding = card.metadata?.automation?.security;
    if (finding?.key.startsWith(`sec:${product.name}:`)) {
      tracked.set(finding.key, { cardId: card.id, finding });
    }
  }
  let number = nextSecNumber(params.cards);
  const actions: SecurityAction[] = [];
  const failing = new Set<string>();
  for (const group of params.groups) {
    failing.add(group.key);
    const card = tracked.get(group.key);
    const count = group.observations.length;
    if (!card) {
      actions.push({
        kind: "create",
        input: {
          boardId: params.boardId,
          title: `[SEC-${String(number).padStart(2, "0")}] ${group.rule}`,
          status: "triage",
          labels: ["security"],
          idempotencyKey: group.key,
          notes: [
            `**Severity:** ${group.severity}`,
            `**Scanner:** ${group.scanner}`,
            `**Rule:** ${group.rule}`,
            `**Product:** [${product.name}](${productUrl})`,
            `Fails the security gate on \`${product.branch}\` at ${count === 1 ? "1 location" : `${count} locations`}:\n${locationList(group, uiUrl)}`,
            "Triage in SecObserve. This card follows the finding and never changes it.",
          ].join("\n\n"),
          metadata: { automation: { security: findingOf(group, product) } },
        },
      });
      number += 1;
    } else if (card.finding.resolvedAt !== undefined) {
      actions.push({
        kind: "comment",
        cardId: card.cardId,
        body: `Failing the security gate again in SecObserve (${count}):\n${locationList(group, uiUrl)}`,
        finding: findingOf(group, product),
      });
    } else if (card.finding.locationsDigest !== group.locationsDigest) {
      actions.push({
        kind: "comment",
        cardId: card.cardId,
        body: `Locations failing the security gate changed in SecObserve (${count}):\n${locationList(group, uiUrl)}`,
        finding: findingOf(group, product),
      });
    }
  }
  for (const [key, card] of tracked) {
    if (!failing.has(key) && card.finding.resolvedAt === undefined) {
      actions.push({
        kind: "comment",
        cardId: card.cardId,
        body: `Resolved in SecObserve at ${new Date(params.now).toISOString()}: no observation in this group fails the security gate any more.`,
        finding: { ...card.finding, resolvedAt: params.now },
      });
    }
  }
  return actions;
}

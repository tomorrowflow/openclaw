/**
 * SecObserve owns every finding's state; Workboard only mirrors the findings
 * that fail a product's security gate as `triage` cards and reads them back.
 */
export const WORKBOARD_SECURITY_SEVERITIES = [
  "critical",
  "high",
  "medium",
  "low",
  "none",
  "unknown",
] as const;

export type WorkboardSecuritySeverity = (typeof WORKBOARD_SECURITY_SEVERITIES)[number];

export function isWorkboardSecuritySeverity(value: unknown): value is WorkboardSecuritySeverity {
  return WORKBOARD_SECURITY_SEVERITIES.some((severity) => severity === value);
}

/**
 * A security card's `metadata.automation.security`: the gate-failing group it
 * follows and what the poll last reported on it, so a later poll comments
 * only on a change.
 */
export type WorkboardSecurityFinding = {
  /** `sec:<product>:<hash of scanner|rule>`, also the card's idempotency key. */
  key: string;
  productId: number;
  scanner: string;
  rule: string;
  severity: WorkboardSecuritySeverity;
  /** Digest of the sorted `file:line` locations last reported on the card. */
  locationsDigest: string;
  /** Set when a poll found no gate-failing observation left in the group. */
  resolvedAt?: number;
};

export type WorkboardSecurityGate = "passed" | "failed" | "disabled";

/** One board's SecObserve product as the last poll read it. */
export type WorkboardSecurityBoard = { boardId: string; productName: string } & (
  | { state: "not_onboarded" }
  | { state: "error"; error: string }
  | {
      state: "onboarded";
      productUrl: string;
      gate: WorkboardSecurityGate;
      counts: Record<WorkboardSecuritySeverity, number>;
      /** Observations on the default branch that fail the security gate. */
      blocking: number;
    }
);

/** `workboard.security.summary`; `enabled: false` when no SecObserve is configured. */
export type WorkboardSecuritySummary =
  | { enabled: false }
  | {
      enabled: true;
      /** When the last poll finished; absent before the first one. */
      polledAt?: number;
      /** Why the last poll read no board, such as a missing token. */
      error?: string;
      boards: WorkboardSecurityBoard[];
    };

/** One gate-failing observation of a security card's group, linked to the SecObserve UI. */
export type WorkboardSecurityObservation = {
  id: number;
  url: string;
  location: string;
  sourceUrl?: string;
  severity: WorkboardSecuritySeverity;
  status: string;
  firstSeen: string;
  lastSeen: string;
};

/** `workboard.security.card`: a security card's group, live from the last poll. */
export type WorkboardSecurityCardRead = {
  finding: WorkboardSecurityFinding;
  productUrl: string;
  /** Empty once the group no longer fails the gate. */
  observations: WorkboardSecurityObservation[];
  polledAt?: number;
};

import {
  isWorkboardSecuritySeverity,
  type WorkboardAgentStart,
  type WorkboardAutomation,
  type WorkboardLaunchState,
  type WorkboardProbe,
  type WorkboardSecurityFinding,
} from "@openclaw/workboard-contract";
import {
  isRecord,
  normalizeBoundedOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { definedFields } from "../record-fields.js";
import { normalizeRunId } from "./store-value-normalizers.js";

// Host-issued automation run state: only trusted store writes may set it, and
// a stored value that fails these shapes is dropped rather than repaired.

function normalizeLaunchTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

/** A probe arm's name, as `probe:<arm>` labels and the probes listing show it. */
export const PROBE_ARM_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

function normalizeProbe(value: unknown): WorkboardProbe | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const of = normalizeBoundedOptionalString(value.of, 120);
  const arm = typeof value.arm === "string" && PROBE_ARM_PATTERN.test(value.arm) ? value.arm : "";
  const createdAt = normalizeLaunchTimestamp(value.createdAt);
  return of && arm && createdAt !== undefined ? { of, arm, createdAt } : undefined;
}

function normalizeAgentStart(value: unknown): WorkboardAgentStart | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const agentId = normalizeBoundedOptionalString(value.agentId, 64);
  const requestedAt = normalizeLaunchTimestamp(value.requestedAt);
  return agentId && requestedAt !== undefined ? { agentId, requestedAt } : undefined;
}

/**
 * The probe and agent start a write leaves on the automation: a trusted
 * write's own value for each field it sets, otherwise the stored one.
 */
export function normalizeHostRunState(
  record: Record<string, unknown>,
  stored: WorkboardAutomation,
  trusted: boolean | undefined,
): Pick<WorkboardAutomation, "probe" | "agentStart"> {
  const value = (key: "probe" | "agentStart") =>
    trusted && Object.hasOwn(record, key) ? record[key] : stored[key];
  return definedFields({
    probe: normalizeProbe(value("probe")),
    agentStart: normalizeAgentStart(value("agentStart")),
  });
}

export function normalizeLaunchState(value: unknown): WorkboardLaunchState | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const requestedSessionKey = normalizeBoundedOptionalString(value.requestedSessionKey, 240);
  const provisionalRunId = normalizeRunId(value.provisionalRunId);
  const preparedAt = normalizeLaunchTimestamp(value.preparedAt);
  if (!requestedSessionKey || !provisionalRunId || preparedAt === undefined) {
    return undefined;
  }
  const identity = { requestedSessionKey, provisionalRunId, preparedAt };
  if (value.phase === "prepared") {
    return { phase: "prepared", ...identity };
  }
  if (value.phase === "accepted") {
    const acceptedAt = normalizeLaunchTimestamp(value.acceptedAt);
    const acceptedSessionKey = normalizeBoundedOptionalString(value.acceptedSessionKey, 240);
    const acceptedRunId = normalizeRunId(value.acceptedRunId);
    return acceptedAt === undefined || !acceptedSessionKey
      ? undefined
      : definedFields<WorkboardLaunchState>({
          phase: "accepted",
          ...identity,
          acceptedAt,
          acceptedSessionKey,
          acceptedRunId,
        });
  }
  if (value.phase === "failed") {
    const failedAt = normalizeLaunchTimestamp(value.failedAt);
    const reason = normalizeBoundedOptionalString(value.reason, 800);
    return failedAt === undefined || !reason
      ? undefined
      : { phase: "failed", ...identity, failedAt, reason };
  }
  return undefined;
}

export function normalizeSecurityFinding(
  record: Record<string, unknown>,
  fallback: WorkboardSecurityFinding | undefined,
): WorkboardSecurityFinding | undefined {
  if (!Object.hasOwn(record, "security")) {
    return fallback;
  }
  const value = record.security;
  if (!isRecord(value)) {
    return undefined;
  }
  const { key, productId, scanner, rule, severity, locationsDigest, resolvedAt } = value;
  if (
    typeof key !== "string" ||
    typeof productId !== "number" ||
    typeof scanner !== "string" ||
    typeof rule !== "string" ||
    !isWorkboardSecuritySeverity(severity) ||
    typeof locationsDigest !== "string"
  ) {
    throw new Error("security finding is malformed.");
  }
  return {
    key,
    productId,
    scanner,
    rule,
    severity,
    locationsDigest,
    ...(typeof resolvedAt === "number" ? { resolvedAt } : {}),
  };
}

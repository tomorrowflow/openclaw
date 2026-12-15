import {
  createDefaultWorkboardSessionsBoardSpec,
  type WorkboardBoardFeed,
  type WorkboardBoardMetadata,
  type WorkboardClassRung,
  type WorkboardAgentStarts,
  type WorkboardOperatorDelegate,
  type WorkboardOrchestrationSettings,
  type WorkboardPreviewSecretRef,
  type WorkboardPreviewSettings,
  type WorkboardTargetRoute,
  type WorkboardVerifierSettings,
} from "@openclaw/workboard-contract";
import { resolveOptionalIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { normalizeAgentIdStrict } from "openclaw/plugin-sdk/routing";
import { isSecretRef, isValidSecretRef } from "openclaw/plugin-sdk/secret-input";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeHeldPaths } from "./held-paths.js";
import {
  assertSecretsNamedForBoard,
  normalizeBoardLinks,
  normalizeBoardSecrets,
} from "./store-board-links.js";
import type { WorkboardBoardInput } from "./store-inputs.js";
import { normalizeBoardId, normalizeWorkspace } from "./store-normalizers.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import { normalizeExecutionTarget, normalizePreviewArgv } from "./store-target-normalizers.js";
import { normalizeBoundedString } from "./store-value-normalizers.js";

export function normalizeBoardMetadata(
  input: WorkboardBoardInput,
  fallback: WorkboardBoardMetadata | undefined,
  now = Date.now(),
): WorkboardBoardMetadata {
  const id = normalizeBoardId(input.id, fallback?.id) ?? "default";
  if (input.kind !== undefined && input.kind !== "cards" && input.kind !== "sessions") {
    throw new Error("board kind must be cards or sessions.");
  }
  if (fallback && input.kind !== undefined && input.kind !== (fallback.kind ?? "cards")) {
    throw new Error("board kind cannot be changed after creation.");
  }
  const kind = input.kind === "sessions" ? "sessions" : fallback?.kind;
  if (input.scope !== undefined && kind !== "sessions") {
    throw new Error("Only Sessions boards accept scope.");
  }
  if (input.scope !== undefined && fallback) {
    throw new Error(
      "scope can only be set when creating a Sessions board. To edit an existing scope, use workboard.sessionsBoard.update.",
    );
  }
  if (kind === "sessions" && id === "default") {
    throw new Error("board kind cannot be changed after creation: default is a cards board.");
  }
  const name = normalizeBoundedString(input.name, fallback?.name, 120, "board name");
  const description = normalizeBoundedString(
    input.description,
    fallback?.description,
    1000,
    "board description",
  );
  const clearAppearance = input.clearAppearance === undefined ? [] : input.clearAppearance;
  if (
    !Array.isArray(clearAppearance) ||
    clearAppearance.some((field) => field !== "icon" && field !== "color")
  ) {
    throw new Error("clearAppearance must be an array containing only icon or color.");
  }
  // Legacy empty/null inputs preserve appearance. Explicit clears take precedence.
  const icon = clearAppearance.includes("icon")
    ? undefined
    : normalizeBoundedString(input.icon, fallback?.icon, 40, "board icon");
  const color = clearAppearance.includes("color")
    ? undefined
    : normalizeBoundedString(input.color, fallback?.color, 40, "board color");
  let automationJobId = fallback?.automationJobId;
  if (input.automationJobId === null) {
    automationJobId = undefined;
  } else if (Object.hasOwn(input, "automationJobId")) {
    automationJobId = normalizeOptionalString(input.automationJobId);
    if (!automationJobId) {
      throw new Error("automation job id must be a non-empty string.");
    }
    if (automationJobId.length > 128) {
      throw new Error("automation job id must be 128 characters or fewer.");
    }
  }
  const defaultWorkspace = Object.hasOwn(input, "defaultWorkspace")
    ? normalizeWorkspace(input.defaultWorkspace, fallback?.defaultWorkspace)
    : fallback?.defaultWorkspace;
  const orchestration = Object.hasOwn(input, "orchestration")
    ? normalizeOrchestration(input.orchestration, fallback?.orchestration, now)
    : fallback?.orchestration;
  const archivedAt = Object.hasOwn(input, "archived")
    ? input.archived === false
      ? undefined
      : now
    : fallback?.archivedAt;
  return {
    id,
    ...(kind ? { kind } : {}),
    ...(kind === "sessions"
      ? { sessions: fallback?.sessions ?? createDefaultWorkboardSessionsBoardSpec(input.scope) }
      : {}),
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(icon ? { icon } : {}),
    ...(color ? { color } : {}),
    ...(automationJobId ? { automationJobId } : {}),
    ...(defaultWorkspace ? { defaultWorkspace } : {}),
    ...(orchestration ? { orchestration } : {}),
    createdAt: fallback?.createdAt ?? now,
    updatedAt: now,
    ...(archivedAt ? { archivedAt } : {}),
  };
}

/** `null` or `""` clears the key; cards keep the IDs they were given. */
function normalizeBoardKey(value: unknown): string | undefined {
  if (value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9]{1,7}$/.test(value)) {
    throw new Error("board key must be 2-8 capital letters or digits, starting with a letter.");
  }
  return value;
}

function normalizeOrchestration(
  value: unknown,
  fallback: WorkboardOrchestrationSettings | undefined,
  now: number,
): WorkboardOrchestrationSettings | undefined {
  if (!isRecord(value)) {
    return fallback;
  }
  const record = value;
  const autoDecompose =
    typeof record.autoDecompose === "boolean" ? record.autoDecompose : fallback?.autoDecompose;
  const autoDecomposePerDispatch =
    resolveOptionalIntegerOption(record.autoDecomposePerDispatch, { min: 1, max: 20 }) ??
    fallback?.autoDecomposePerDispatch;
  const maxActivePerOwner =
    resolveOptionalIntegerOption(record.maxActivePerOwner, { min: 1, max: 20 }) ??
    fallback?.maxActivePerOwner;
  const defaultAssignee = normalizeBoundedString(
    record.defaultAssignee,
    fallback?.defaultAssignee,
    120,
    "default assignee",
  );
  const orchestratorProfile = normalizeBoundedString(
    record.orchestratorProfile,
    fallback?.orchestratorProfile,
    120,
    "orchestrator profile",
  );
  const key = Object.hasOwn(record, "key") ? normalizeBoardKey(record.key) : fallback?.key;
  // Without a fallback the normalizer drops dispatcher-owned worktree state.
  const defaultTarget = Object.hasOwn(record, "defaultTarget")
    ? normalizeExecutionTarget(record.defaultTarget)
    : fallback?.defaultTarget;
  const targetRoutes = Object.hasOwn(record, "targetRoutes")
    ? normalizeTargetRoutes(record.targetRoutes)
    : fallback?.targetRoutes;
  const classRungs = Object.hasOwn(record, "classRungs")
    ? normalizeClassRungs(record.classRungs, fallback?.classRungs, now)
    : fallback?.classRungs;
  const heldPaths = Object.hasOwn(record, "heldPaths")
    ? normalizeHeldPaths(record.heldPaths)
    : fallback?.heldPaths;
  const mergeAccepted = Object.hasOwn(record, "mergeAccepted")
    ? normalizeMergeAccepted(record.mergeAccepted)
    : fallback?.mergeAccepted;
  // Accepts made before the operator turned it on are not merged.
  const mergeAcceptedSince = mergeAccepted
    ? fallback?.mergeAccepted
      ? (fallback.mergeAcceptedSince ?? now)
      : now
    : undefined;
  const verifier = Object.hasOwn(record, "verifier")
    ? normalizeVerifier(record.verifier, "verifier")
    : fallback?.verifier;
  const crossVerifier = Object.hasOwn(record, "crossVerifier")
    ? normalizeVerifier(record.crossVerifier, "crossVerifier")
    : fallback?.crossVerifier;
  const preview = Object.hasOwn(record, "preview")
    ? normalizePreviewSettings(record.preview)
    : fallback?.preview;
  const env = Object.hasOwn(record, "env") ? normalizeProjectEnv(record.env) : fallback?.env;
  const feed = Object.hasOwn(record, "feed") ? normalizeBoardFeed(record.feed) : fallback?.feed;
  const operatorDelegate = Object.hasOwn(record, "operatorDelegate")
    ? normalizeOperatorDelegate(record.operatorDelegate)
    : fallback?.operatorDelegate;
  const agentStarts = Object.hasOwn(record, "agentStarts")
    ? normalizeAgentStarts(record.agentStarts)
    : fallback?.agentStarts;
  const links = Object.hasOwn(record, "links")
    ? normalizeBoardLinks(record.links)
    : fallback?.links;
  const secrets = Object.hasOwn(record, "secrets")
    ? normalizeBoardSecrets(record.secrets)
    : fallback?.secrets;
  assertSecretsNamedForBoard(key, secrets);
  // It runs only after the verifier passed, so alone it would never run.
  if (crossVerifier && !verifier) {
    throw new Error("crossVerifier needs a verifier: it runs after the verifier passed.");
  }
  const next: WorkboardOrchestrationSettings = {
    ...(autoDecompose !== undefined ? { autoDecompose } : {}),
    ...(autoDecomposePerDispatch ? { autoDecomposePerDispatch } : {}),
    ...(maxActivePerOwner ? { maxActivePerOwner } : {}),
    ...(defaultAssignee ? { defaultAssignee } : {}),
    ...(orchestratorProfile ? { orchestratorProfile } : {}),
    ...(key ? { key } : {}),
    ...(defaultTarget ? { defaultTarget } : {}),
    ...(targetRoutes?.length ? { targetRoutes } : {}),
    ...(classRungs && Object.keys(classRungs).length ? { classRungs } : {}),
    ...(heldPaths?.length ? { heldPaths } : {}),
    ...(mergeAccepted ? { mergeAccepted, mergeAcceptedSince } : {}),
    ...(verifier ? { verifier } : {}),
    ...(crossVerifier ? { crossVerifier } : {}),
    ...(preview ? { preview } : {}),
    ...(env ? { env } : {}),
    ...(feed ? { feed } : {}),
    ...(operatorDelegate ? { operatorDelegate } : {}),
    ...(agentStarts ? { agentStarts } : {}),
    ...(links ? { links } : {}),
    ...(secrets ? { secrets } : {}),
  };
  return Object.keys(next).length ? next : undefined;
}

// `false` or `null` turns it off.
function normalizeMergeAccepted(value: unknown): true | undefined {
  if (value === true) {
    return true;
  }
  if (value === false || value === null) {
    return undefined;
  }
  throw new Error("mergeAccepted must be true, false, or null.");
}

// `feed: null` turns the feed off.
function normalizeBoardFeed(value: unknown): WorkboardBoardFeed | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error(
      "feed must be { channel, to, accountId?, operatorId?, agentId?, controlUiUrl? } or null.",
    );
  }
  const channel = normalizeBoundedString(value.channel, undefined, 40, "feed channel");
  const to = normalizeBoundedString(value.to, undefined, 200, "feed to");
  if (!channel || !to) {
    throw new Error("feed needs a channel and a to target.");
  }
  const accountId = normalizeBoundedString(value.accountId, undefined, 120, "feed accountId");
  const operatorId = normalizeBoundedString(value.operatorId, undefined, 120, "feed operatorId");
  const agentId = normalizeBoundedString(value.agentId, undefined, 120, "feed agentId");
  const controlUiUrl = normalizeControlUiUrl(value.controlUiUrl);
  return {
    channel,
    to,
    ...(accountId ? { accountId } : {}),
    ...(operatorId ? { operatorId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(controlUiUrl ? { controlUiUrl } : {}),
  };
}

function normalizeControlUiUrl(value: unknown): string | undefined {
  const text = normalizeBoundedString(value, undefined, 300, "feed controlUiUrl");
  if (!text) {
    return undefined;
  }
  const url = URL.parse(text);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.search || url.hash) {
    throw new Error("feed controlUiUrl must be an http(s) address without a query or fragment.");
  }
  return url.href.replace(/\/+$/u, "");
}

// The agent's tool calls carry `agent:<canonical id>`, so any other spelling would never match.
function canonicalAgentId(value: unknown, field: string): string {
  const agentId = normalizeOptionalString(value);
  const canonical = agentId ? normalizeAgentIdStrict(agentId) : undefined;
  if (!agentId || !canonical?.ok || canonical.value !== agentId) {
    throw new Error(
      `${field} needs a canonical agentId: up to 64 lower-case letters, digits, _ or -, starting with a letter or digit.`,
    );
  }
  return agentId;
}

// `operatorDelegate: null` takes the delegation back.
function normalizeOperatorDelegate(value: unknown): WorkboardOperatorDelegate | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error("operatorDelegate must be { agentId, automationJobId? } or null.");
  }
  const agentId = canonicalAgentId(value.agentId, "operatorDelegate");
  const automationJobId = normalizeBoundedString(
    value.automationJobId,
    undefined,
    128,
    "operatorDelegate automationJobId",
  );
  return { agentId, ...(automationJobId ? { automationJobId } : {}) };
}

const MAX_AGENT_STARTS_PER_DAY = 50;

// `agentStarts: null` takes the grant back.
function normalizeAgentStarts(value: unknown): WorkboardAgentStarts | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error("agentStarts must be { agentId, perDay, rungs } or null.");
  }
  const agentId = canonicalAgentId(value.agentId, "agentStarts");
  const { perDay, rungs } = value;
  if (
    typeof perDay !== "number" ||
    !Number.isInteger(perDay) ||
    perDay < 1 ||
    perDay > MAX_AGENT_STARTS_PER_DAY
  ) {
    throw new Error(
      `agentStarts perDay must be a whole number from 1 to ${MAX_AGENT_STARTS_PER_DAY}.`,
    );
  }
  if (
    !Array.isArray(rungs) ||
    rungs.length === 0 ||
    !rungs.every((rung) => rung === "a" || rung === "b" || rung === "c")
  ) {
    throw new Error('agentStarts rungs must list one or more of "a", "b", "c".');
  }
  return { agentId, perDay, rungs: [...new Set(rungs)].toSorted() };
}

const MAX_PROJECT_ENV_VALUE_CHARS = 1000;

// One line each: the values are listed in every ticket brief.
function normalizeProjectEnv(value: unknown): Record<string, string> | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error("env must map variable names to plain values.");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_PREVIEW_ENV) {
    throw new Error(`env takes at most ${MAX_PREVIEW_ENV} variables.`);
  }
  const env: Record<string, string> = {};
  for (const [name, entry] of entries) {
    if (!PREVIEW_ENV_NAME.test(name)) {
      throw new Error(
        `env name ${JSON.stringify(name.slice(0, 64))} must be upper-case letters, digits, and underscores, not starting with a digit.`,
      );
    }
    if (
      typeof entry !== "string" ||
      entry.length > MAX_PROJECT_ENV_VALUE_CHARS ||
      /[\r\n]/.test(entry)
    ) {
      throw new Error(
        `env ${name} must be one line of at most ${MAX_PROJECT_ENV_VALUE_CHARS} characters; a credential belongs in preview.env as a store SecretRef.`,
      );
    }
    env[name] = entry;
  }
  return entries.length > 0 ? env : undefined;
}

const MIN_PREVIEW_PORT = 1024;
const MAX_PREVIEW_PORT = 65535;
const MAX_PREVIEW_ENV = 32;
// Upper case only, which also keeps `__proto__` and `constructor` out of the map.
const PREVIEW_ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

// `preview: null` removes it.
function normalizePreviewSettings(value: unknown): WorkboardPreviewSettings | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || !isRecord(value.ports)) {
    throw new Error("preview needs up, down, and ports: { from, to }.");
  }
  const up = normalizePreviewArgv(value.up, "preview up");
  const down = normalizePreviewArgv(value.down, "preview down");
  const { from, to } = value.ports;
  if (!isPreviewPort(from) || !isPreviewPort(to) || from > to) {
    throw new Error(
      `preview ports must be integers from ${MIN_PREVIEW_PORT} to ${MAX_PREVIEW_PORT} with from <= to.`,
    );
  }
  const env = normalizePreviewEnv(value.env);
  return { up, down, ports: { from, to }, ...(env ? { env } : {}) };
}

// Values are store SecretRefs only, so board reads never carry a credential
// and a preview never reaches the Gateway's own env, files, or commands.
function normalizePreviewEnv(
  value: unknown,
): Record<string, WorkboardPreviewSecretRef> | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error("preview env must map variable names to store SecretRefs.");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_PREVIEW_ENV) {
    throw new Error(`preview env takes at most ${MAX_PREVIEW_ENV} variables.`);
  }
  const env: Record<string, WorkboardPreviewSecretRef> = {};
  for (const [name, ref] of entries) {
    if (!PREVIEW_ENV_NAME.test(name)) {
      throw new Error(
        `preview env name ${JSON.stringify(name.slice(0, 64))} must be upper-case letters, digits, and underscores, not starting with a digit.`,
      );
    }
    // isSecretRef narrows the unknown input; isValidSecretRef takes a SecretRef.
    if (!isSecretRef(ref) || ref.source !== "store" || !isValidSecretRef(ref)) {
      throw new Error(
        `preview env ${name} must be a store SecretRef such as {"source": "store", "provider": "default", "id": "${name}"}; store the value with \`openclaw secrets store set ${name}\`.`,
      );
    }
    env[name] = { source: "store", provider: ref.provider, id: ref.id };
  }
  return entries.length > 0 ? env : undefined;
}

/**
 * Whether a save changes what a preview's `up` receives while it holds
 * secrets: its secret env, or its argv or the project env while the board
 * has secret env, since either could send the values anywhere.
 */
export function changesPreviewSecrets(
  before: WorkboardOrchestrationSettings | undefined,
  after: WorkboardOrchestrationSettings | undefined,
): boolean {
  const sorted = (env: Record<string, unknown> | undefined) =>
    JSON.stringify(Object.entries(env ?? {}).toSorted(([a], [b]) => a.localeCompare(b)));
  if (sorted(before?.preview?.env) !== sorted(after?.preview?.env)) {
    return true;
  }
  return (
    after?.preview?.env !== undefined &&
    (JSON.stringify(before?.preview?.up) !== JSON.stringify(after.preview.up) ||
      sorted(before?.env) !== sorted(after.env))
  );
}

function isPreviewPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_PREVIEW_PORT &&
    value <= MAX_PREVIEW_PORT
  );
}

// The same `provider/model` shape a session's `model` takes; `verifier: null` removes it.
const VERIFIER_MODEL_PATTERN = /^[^\s/]+\/\S+$/;

function normalizeVerifier(
  value: unknown,
  field: "verifier" | "crossVerifier",
): WorkboardVerifierSettings | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error(`${field} needs a non-empty agentId and a model.`);
  }
  const agentId = normalizeBoundedString(value.agentId, undefined, 120, `${field} agentId`);
  const model = normalizeBoundedString(value.model, undefined, 160, `${field} model`);
  if (!agentId || !model) {
    throw new Error(`${field} needs a non-empty agentId and a model.`);
  }
  if (!VERIFIER_MODEL_PATTERN.test(model)) {
    throw new Error(`${field} model ${model} must be provider/model.`);
  }
  const fallbacks = normalizeVerifierFallbacks(value.fallbacks, model, field);
  const settings = { agentId, model, ...(fallbacks.length ? { fallbacks } : {}) };
  const rawSample = value.sampleEvery;
  if (rawSample === undefined || rawSample === null) {
    return settings;
  }
  if (field === "verifier") {
    throw new Error("verifier verifies every round; sampleEvery belongs to the crossVerifier.");
  }
  const sampleEvery = resolveOptionalIntegerOption(rawSample, { min: 1, max: 100 });
  if (sampleEvery === undefined || sampleEvery !== rawSample) {
    throw new Error(`${field} sampleEvery must be an integer from 1 to 100.`);
  }
  return { ...settings, sampleEvery };
}

const MAX_VERIFIER_FALLBACKS = 5;

function normalizeVerifierFallbacks(
  value: unknown,
  model: string,
  field: "verifier" | "crossVerifier",
): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_VERIFIER_FALLBACKS) {
    throw new Error(
      `${field} fallbacks must be a list of at most ${MAX_VERIFIER_FALLBACKS} provider/model entries.`,
    );
  }
  const fallbacks = value.map((entry) => {
    const fallback = normalizeBoundedString(entry, undefined, 160, `${field} fallback`);
    if (!fallback || !VERIFIER_MODEL_PATTERN.test(fallback)) {
      throw new Error(`${field} fallback ${String(entry)} must be provider/model.`);
    }
    return fallback;
  });
  if (new Set([model, ...fallbacks]).size !== fallbacks.length + 1) {
    throw new Error(`${field} fallbacks must differ from its model and from each other.`);
  }
  return fallbacks;
}

const MAX_CLASS_RUNGS = 50;
// A card label is at most 40 characters, so a class name after `class:` is at most 34.
const MAX_CLASS_NAME_CHARS = 34;

function normalizeClassRungs(
  value: unknown,
  stored: Record<string, WorkboardClassRung> | undefined,
  now: number,
): Record<string, WorkboardClassRung> {
  if (value === null) {
    return {};
  }
  const entries = isRecord(value) ? Object.entries(value) : undefined;
  if (!entries || entries.length > MAX_CLASS_RUNGS) {
    throw new Error(`class rungs must be an object of at most ${MAX_CLASS_RUNGS} classes.`);
  }
  return Object.fromEntries(
    entries.map(([name, entry]): [string, WorkboardClassRung] => {
      if (!name || name !== name.trim() || name.length > MAX_CLASS_NAME_CHARS) {
        throw new Error(
          `class rung names must be 1 to ${MAX_CLASS_NAME_CHARS} characters without surrounding spaces.`,
        );
      }
      if (name.startsWith("class:")) {
        throw new Error(`class rung ${name} must name the class without the class: prefix.`);
      }
      if (!isRecord(entry) || (entry.rung !== "a" && entry.rung !== "b" && entry.rung !== "c")) {
        throw new Error(`class rung ${name} needs rung a, b, or c.`);
      }
      let sampleEvery: number | undefined;
      if (entry.sampleEvery !== undefined && entry.sampleEvery !== null) {
        sampleEvery = resolveOptionalIntegerOption(entry.sampleEvery, { min: 1, max: 100 });
        if (sampleEvery === undefined || sampleEvery !== entry.sampleEvery) {
          throw new Error(`class rung ${name} sampleEvery must be an integer from 1 to 100.`);
        }
      }
      const previous = stored && Object.hasOwn(stored, name) ? stored[name] : undefined;
      let since: number | undefined;
      if (entry.since !== undefined && entry.since !== null) {
        // An explicit value is the operator's backfill of a change made before stamping.
        since = resolveOptionalIntegerOption(entry.since, { min: 0, max: now });
        if (since === undefined || since !== entry.since) {
          throw new Error(`class rung ${name} since must be an epoch ms integer from 0 to now.`);
        }
      } else {
        // An unlisted class is at rung a, so listing it at a changes nothing.
        since = entry.rung === (previous?.rung ?? "a") ? previous?.since : now;
      }
      return [
        name,
        {
          rung: entry.rung,
          ...(sampleEvery === undefined ? {} : { sampleEvery }),
          ...(since === undefined ? {} : { since }),
        },
      ];
    }),
  );
}

const MAX_TARGET_ROUTES = 20;

/** Labels match card labels exactly, so they share the card label normalizer. */
function normalizeTargetRoutes(value: unknown): WorkboardTargetRoute[] {
  if (value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_TARGET_ROUTES) {
    throw new Error(`target routes must be an array of at most ${MAX_TARGET_ROUTES} routes.`);
  }
  const claimed = new Set<string>();
  return value.map((route) => {
    if (!isRecord(route) || !Array.isArray(route.labels)) {
      throw new Error("each target route needs labels and a target.");
    }
    // The card label normalizer stops at 12; refuse rather than drop a route label.
    if (route.labels.length > 12) {
      throw new Error("a target route can name at most 12 labels.");
    }
    const labels = normalizeCappedStringList(route.labels, "labels");
    if (!labels.length) {
      throw new Error("target route labels must name at least one label.");
    }
    for (const label of labels) {
      if (claimed.has(label)) {
        throw new Error(`target route label ${label} appears in more than one route.`);
      }
      claimed.add(label);
    }
    const target = normalizeExecutionTarget(route.target);
    if (!target) {
      throw new Error("each target route needs labels and a target.");
    }
    const alternateTargets = normalizeAlternateTargets(route.alternateTargets, target.nodeId);
    if (route.maxConcurrent === undefined || route.maxConcurrent === null) {
      // Without a per-node cap every card would take the first node.
      if (alternateTargets.length) {
        throw new Error("a target route with alternateTargets needs maxConcurrent.");
      }
      return { labels, target };
    }
    const maxConcurrent = resolveOptionalIntegerOption(route.maxConcurrent, { min: 1, max: 16 });
    if (maxConcurrent === undefined || maxConcurrent !== route.maxConcurrent) {
      throw new Error("target route maxConcurrent must be an integer from 1 to 16.");
    }
    return {
      labels,
      target,
      ...(alternateTargets.length ? { alternateTargets } : {}),
      maxConcurrent,
    };
  });
}

const MAX_ALTERNATE_TARGETS = 7;

function normalizeAlternateTargets(
  value: unknown,
  primaryNodeId: string,
): NonNullable<WorkboardTargetRoute["alternateTargets"]> {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_ALTERNATE_TARGETS) {
    throw new Error(
      `target route alternateTargets must be an array of at most ${MAX_ALTERNATE_TARGETS} targets.`,
    );
  }
  const nodeIds = new Set([primaryNodeId]);
  return value.map((entry) => {
    const target = normalizeExecutionTarget(entry);
    if (!target) {
      throw new Error("each target route alternate target needs a node-claude target.");
    }
    // Slots are counted per node, so a node can appear in a route only once.
    if (nodeIds.has(target.nodeId)) {
      throw new Error(`target route node ${target.nodeId} appears more than once.`);
    }
    nodeIds.add(target.nodeId);
    return target;
  });
}

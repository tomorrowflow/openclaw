import path from "node:path";
import type {
  WorkboardCard,
  WorkboardExecutionTarget,
  WorkboardNodeVerification,
  WorkboardNodeVerificationFinding,
  WorkboardNodeVisualRead,
  WorkboardNodeWorktree,
  WorkboardOrchestrationSettings,
  WorkboardVerificationModelFailure,
  WorkboardVerificationVerdict,
  WorkboardVerifierSettings,
} from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { WorkboardLifecycleSessionReader } from "./lifecycle-sessions.js";
import { projectEnvSection } from "./node-ticket-brief.js";
import { lastAssistantReply } from "./node-ticket-report.js";
import { type RoundReviewBase, roundReviewBase } from "./node-ticket-review-base.js";
import { normalizeNodeVisualRead, normalizeVerificationFindings } from "./node-ticket-rounds.js";
import {
  cardInSample,
  isVerificationComment,
  nodeCloneGit,
  nodeTicketTarget,
  runNodeCommand,
  sessionCreateRunError,
  type WorkboardNodeTicketRuntime,
} from "./node-ticket.js";
import {
  currentNodeVerification,
  type ImportedHandoff,
  type VerificationSlot,
} from "./review-readiness.js";
import { sanitizeSessionSegment, workboardSessionHasActiveRun } from "./session-link.js";
import { MAX_COMMENT_BODY_CHARS } from "./store-constants.js";
import { capText } from "./store-normalizers.js";
import type { WorkboardStore } from "./store.js";

/** The fence of the block that ends a verifier session's final message. */
export const VERIFICATION_FENCE = "workboard-verification";
/** How a verifier's summary starts when the full test suite gave no result. */
export const NO_FULL_SUITE_PROOF = "No full-suite proof:";
const VERIFICATION_PATTERN = new RegExp(
  "```" + VERIFICATION_FENCE + "\\s*\\n([\\s\\S]*?)\\n```",
  "g",
);
const VERIFICATION_SESSION_GROUP = "Verification";
// The verifier's last messages hold its last reply; earlier ones are not read.
const VERIFICATION_HISTORY_LIMIT = 20;
const MAX_VERIFICATION_SUMMARY_CHARS = 2000;
// The record's own write wakes the sweep at once, possibly before the session
// view lists the new run; until a reply exists, a young session is starting.
const VERIFICATION_START_GRACE_MS = 2 * 60_000;

/** A node ticket waiting in review on its imported round: where a verification starts. */
type ImportedReviewRound = {
  target: WorkboardExecutionTarget & { kind: "node-claude" };
  worktree: WorkboardNodeWorktree;
  handoff: ImportedHandoff;
  round: number;
};

function importedReviewRound(card: WorkboardCard): ImportedReviewRound | undefined {
  const target = nodeTicketTarget(card);
  const worktree = target?.worktree;
  const handoff = worktree?.handoff;
  if (
    !target ||
    !worktree ||
    handoff?.phase !== "imported" ||
    card.status !== "review" ||
    card.metadata?.archivedAt
  ) {
    return undefined;
  }
  return { target, worktree, handoff, round: worktree.rework?.round ?? 0 };
}

/**
 * A node ticket whose worktree record carries a running verification. The
 * verifier session runs on the node whatever the card's status, so it settles
 * after the operator decided the round, archived the card, or a rework round
 * launched, and whether or not the record is the imported round's.
 */
type RunningVerification = {
  target: ImportedReviewRound["target"];
  worktree: WorkboardNodeWorktree;
  slot: VerificationSlot;
  verification: Extract<WorkboardNodeVerification, { phase: "running" }>;
};

function runningNodeVerification(card: WorkboardCard): RunningVerification | undefined {
  const target = nodeTicketTarget(card);
  const worktree = target?.worktree;
  if (!target || !worktree) {
    return undefined;
  }
  for (const slot of ["verification", "crossVerification"] as const) {
    const verification = worktree[slot];
    if (verification?.phase === "running") {
      return { target, worktree, slot, verification };
    }
  }
  return undefined;
}

export type NodeVerifiers = Pick<
  WorkboardOrchestrationSettings,
  "verifier" | "crossVerifier" | "env"
>;

export type NodeVerificationStep =
  | {
      kind: "start";
      round: ImportedReviewRound;
      slot: VerificationSlot;
      verifier: WorkboardVerifierSettings;
      projectEnv: Record<string, string> | undefined;
    }
  | ({ kind: "settle" } & RunningVerification);

/**
 * Whether a round's import picks it for cross-verification: it ran at rung c
 * on a board with a cross-verifier, is no probe (nobody accepts one), and is
 * in the cross-verifier's sample: every round without `sampleEvery`, else
 * every reworked round and 1 in `sampleEvery` others by card id. The pick is
 * salted so it is independent of the review sample: with the same hash the
 * cross-verified cards would be exactly the ones a person reads, and the
 * rest would get neither. The import stamps the answer as
 * `handoff.crossVerify`, the one owner the verification step, the readiness
 * gate, and the accept read.
 */
export function crossVerifies(
  card: WorkboardCard,
  worktree: Pick<WorkboardNodeWorktree, "rung" | "rework">,
  orchestration: NodeVerifiers | undefined,
): boolean {
  const crossVerifier = orchestration?.crossVerifier;
  if (!orchestration?.verifier || !crossVerifier || worktree.rung !== "c") {
    return false;
  }
  if (card.metadata?.automation?.probe) {
    return false;
  }
  return (
    (worktree.rework?.round ?? 0) > 0 ||
    cardInSample(`cross:${card.id}`, crossVerifier.sampleEvery ?? 1)
  );
}

/**
 * What the handoff pass owes a card's verification: settle the one that runs,
 * in any card status, or start one when the board has a verifier and the
 * imported round in review has none yet. A round its import stamped
 * `crossVerify` then gets the board's cross-verifier once its verification
 * passed, one after the other so the two never share the node's build
 * caches. The board is read only for a round that could start one, so a
 * sweep over the board's cards costs no lookup per card. A running record
 * settles even after the operator removed its verifier.
 */
export async function nodeVerificationStep(
  card: WorkboardCard,
  verifiersOf: () => Promise<NodeVerifiers | undefined>,
): Promise<NodeVerificationStep | undefined> {
  const running = runningNodeVerification(card);
  if (running) {
    return { kind: "settle", ...running };
  }
  const round = importedReviewRound(card);
  if (!round) {
    return undefined;
  }
  const verification = currentNodeVerification(round.worktree, round.handoff);
  if (!verification) {
    const board = await verifiersOf();
    return board?.verifier
      ? {
          kind: "start",
          round,
          slot: "verification",
          verifier: board.verifier,
          projectEnv: board.env,
        }
      : undefined;
  }
  if (
    verification.phase !== "done" ||
    verification.verdict !== "pass" ||
    round.handoff.crossVerify !== true ||
    currentNodeVerification(round.worktree, round.handoff, "crossVerification")
  ) {
    return undefined;
  }
  const board = await verifiersOf();
  return board?.crossVerifier
    ? {
        kind: "start",
        round,
        slot: "crossVerification",
        verifier: board.crossVerifier,
        projectEnv: board.env,
      }
    : undefined;
}

/** The card's verify name for a round: `verify-<card8>-r<round>`, the session key's stem. */
function verificationName(card: WorkboardCard, round: number): string {
  return `verify-${sanitizeSessionSegment(card.id.slice(0, 8), "card")}-r${round}`;
}

/**
 * The verify worktree folder: the cross-verifier gets its own (`xverify-...`) so a reset or
 * removal in one slot never takes the folder the other slot's session works in. Records written
 * before the split keep their stored `path`, which settle and cleanup read.
 */
function verificationWorktreeName(
  card: WorkboardCard,
  round: number,
  slot: VerificationSlot,
): string {
  return `${slot === "crossVerification" ? "x" : ""}${verificationName(card, round)}`;
}

/**
 * The session key of the round's next verification run: `agent:<agentId>:
 * verify-<card8>-r<round>-v<n>` (`-x<n>` for the cross-verifier, which may be
 * the same agent on another model), where `n` counts the verification
 * comments the round's earlier runs posted. Each run gets a fresh session, so
 * a re-run never settles on a previous reply. The count is durable: a crash
 * between create and record computes the same key and adopts the session it
 * created.
 */
function verificationSessionKey(
  card: WorkboardCard,
  round: ImportedReviewRound,
  slot: VerificationSlot,
  verifier: WorkboardVerifierSettings,
  failedModels: number,
  reportRetry: boolean,
): string {
  const runs = (card.metadata?.comments ?? []).filter(
    (comment) => comment.createdAt >= round.handoff.importedAt && isVerificationComment(comment),
  ).length;
  const agent = sanitizeSessionSegment(verifier.agentId, "agent");
  const run = slot === "crossVerification" ? "x" : "v";
  // A run that falls through to the next model gets a fresh session: `-f<n>` counts the models
  // that failed before it, which only grows, so a crash before the record computes the same key.
  const fallthrough = failedModels > 0 ? `-f${failedModels}` : "";
  const retry = reportRetry ? "-p1" : "";
  return `agent:${agent}:${verificationName(card, round.round)}-${run}${runs}${fallthrough}${retry}`;
}

/** The round's range as the node clone resolves it. */
type VerificationRange = {
  base: RoundReviewBase;
  /** The recorded round start, when the node clone has no such commit. */
  unresolved?: string;
};

/**
 * The round's own commits in the node clone: the range the import checked and
 * recorded, of which a rework round's earlier rounds are already on the PR
 * branch. A start the clone lacks falls back to where the round started.
 */
async function verificationRange(
  runtime: WorkboardNodeTicketRuntime,
  round: ImportedReviewRound,
): Promise<VerificationRange> {
  const { target, worktree, handoff } = round;
  const head = handoff.headCommit;
  const git = nodeCloneGit(runtime, target.nodeId, target.repoPath);
  const recorded = worktree.rounds?.find(
    (entry) => entry.round === round.round && entry.changes?.to === head,
  )?.changes?.from;
  const resolves =
    recorded !== undefined &&
    (await git(["rev-parse", "--verify", "--quiet", `${recorded}^{commit}`])).code === 0;
  const from = resolves ? recorded : (worktree.rework?.startCommit ?? worktree.baseCommit);
  return {
    base: await roundReviewBase(git, from, head),
    ...(recorded !== undefined && !resolves ? { unresolved: recorded } : {}),
  };
}

function rangeLine(base: RoundReviewBase, head: string): string {
  const commits = `\`git log --oneline --first-parent ${base.from}..${head}\``;
  switch (base.kind) {
    case "linear":
      return `- The round's range is \`${base.from}..${head}\`: \`git log --oneline ${base.from}..${head}\` lists its commits, \`git diff ${base.from}..${head}\` its changes.`;
    case "merged":
      return `- The round's commits: ${commits}. It merged its base branch in \`${base.merge}\`, so \`git diff ${base.tree} ${head}\` shows its changes: the diff from git's automatic merge of \`${base.from}\` with what \`${base.merge}\` merged in, which leaves out the base branch's changes and shows how the round resolved any conflict.`;
    case "unmerged":
      return `- The round's commits: ${commits}. It merged its base branch in \`${base.merge}\`, and git on this node could not rebuild that merge, so \`git diff ${base.from}..${head}\` also carries the base branch's changes that \`${base.merge}\` brought in. Judge the round by its own commits, not by what the merge brought in.`;
  }
}

function rangeLines(range: VerificationRange, head: string): string[] {
  return [
    ...(range.unresolved
      ? [
          `- The recorded round start \`${range.unresolved}\` is not a commit in this clone, so the range starts at \`${range.base.from}\`, the commit the round started from.`,
        ]
      : []),
    rangeLine(range.base, head),
  ];
}

export function verificationMessage(params: {
  card: WorkboardCard;
  round: ImportedReviewRound;
  range: VerificationRange;
  verifyPath: string;
  projectEnv: Record<string, string> | undefined;
}): string {
  const { card, verifyPath } = params;
  const { target, worktree, handoff, round } = params.round;
  const head = handoff.headCommit;
  const notes = card.notes?.trim();
  return [
    `Verify this Workboard ticket's imported round: ${card.title} (card \`${card.id}\`, round ${round})`,
    "",
    "You did not write this change; another session did. Judge the artifact, not its author's account of it.",
    "",
    "## Where",
    `- Node ${target.nodeId}. Your working directory is the detached worktree \`${verifyPath}\` at commit \`${head}\`, the round's imported head. Stay inside it.`,
    ...rangeLines(params.range, head),
    "- The worktree is a fresh checkout without the ticket session's virtualenv, `node_modules` or build output. Before the proof, set up what its commands need with the install command the repository's AGENTS.md names (a `.venv`, for example). A local environment you can create is never a reason for `error`.",
    "- Ticket sessions build on this node while you verify. Where a proof command names a build cache outside this worktree (such as `xcodebuild -derivedDataPath <dir>`), use `<dir>-verify` instead: the shared one is locked by their builds, and yours stays warm across verifications.",
    `- Where a proof command runs on a named simulator (such as \`xcodebuild -destination 'platform=iOS Simulator,name=<device>'\`), ticket sessions test on that simulator too, and a test run on it while theirs runs gets killed or stalls. Create your own instead: \`xcrun simctl create ${verificationName(card, round)} "<device>"\` prints its udid; boot it with \`xcrun simctl boot <udid>\` and \`xcrun simctl bootstatus <udid> -b\`, and use \`id=<udid>\` in place of \`name=<device>\`. Run \`xcrun simctl delete <udid>\` before your reply, also when the proof failed, so its caches go with it.`,
    ...(worktree.rework
      ? [
          `- This is rework round ${round}; the whole ticket since its base is \`${worktree.baseCommit}..${head}\`.`,
        ]
      : []),
    "",
    "## The ticket",
    ...(notes
      ? ["The card's notes are the spec. Their Proof section names the proof to re-run.", "", notes]
      : ["The card has no notes; the commit messages and the diff are the spec."]),
    "",
    ...projectEnvSection(
      params.projectEnv,
      "Set them for the commands that need them, for example by prefixing the command with the assignment.",
    ),
    "## What to do",
    "1. Re-run the proof the notes name from this worktree and note what each command printed. Run each command as one exec call and wait for that call's result, with a timeout that covers it (a full iOS test suite can run past ten minutes); never wrap a run in a background script of your own that you poll with sleeps, and never re-run a step whose result you already have.",
    "   Where the proof runs the same test suite on the base commit and again on the head only to show the suite was green before the change, run the head first and the base only when the head fails, to tell a failure the round caused from one it inherited. A base run the notes need for its own result (a new test that must fail on the base) still runs.",
    `   Then the full test suite, unless the notes' proof already ran it: the full-suite command the repository's AGENTS.md names, exactly as written, with a timeout of three times the run time AGENTS.md gives for it; with no command named there, the whole suite run the way AGENTS.md runs tests, with a 60-minute timeout, and its run time in the summary. Targeted tests never stand in for it. When the full suite timed out, could not start, or ran only in part, begin the summary with \`${NO_FULL_SUITE_PROOF}\` and the reason, and the verdict cannot be \`pass\`.`,
    "2. Then try to break the change: check each acceptance criterion with a `file:line` or a command that shows it; try the sibling entry points of what changed; async, cancel, and restart state; the boundaries against the other side of each interface; and drift between the code and its docs or ADRs.",
    "3. Throwaway probe tests and scratch files are fine inside this worktree. Never commit, push, or touch other worktrees or branches.",
    "4. A proof the notes mark `Operator-run` is not a failure when you cannot run it. A style preference is not a failure.",
    "5. Judge each failure you find against the failure scope: the notes' `Failure scope:` line, or else one fault at a time, a client cancellation, or a restart. A failure that needs two simultaneous faults, or a destructive admin operation (a reset, wipe, or delete) racing the operation under test, is beyond scope and not a finding: name it in the summary under `Beyond scope:` with a proposed follow-up card.",
    "",
    "## Screenshots",
    'When the proof captures screenshots (the project\'s skill says where), look at each one. In one `exec` script, downscale each PNG to a JPEG no wider than 800 px (`sips -Z 800 -s format jpeg -s formatOptions 65 in.png --out out.jpg` through your node exec tool), base64 it (`base64 -i out.jpg`), and call `image("data:image/jpeg;base64,<base64>")` in the script so the images come back to you as image blocks. Never send a full-size PNG.',
    "Record what you saw in the block's `visual` part: per screenshot its path, what it shows (the selected tab, the text, which button is filled, any alert, whether dark mode changed the colors), and `looks_right` or `problem`, plus the overall visual verdict. The visual check is operator-run: it never makes your verdict `fail` or `error`. A round without screenshots, or a session that cannot show itself an image, records `not_checked`, not `error`.",
    "What you saw on the screenshots goes only in `visual`, never in `summary` or `findings`, since the operator compares it with their own look. A defect in the app's state that the proof shows by other means (a crash, a wrong accessibility tree, a failing test) still belongs in the findings.",
    "",
    "End your final message with exactly one block:",
    "",
    "```" + VERIFICATION_FENCE,
    '{"verdict":"pass|fail|error","summary":"what you ran and what you found, in plain words","findings":[{"path":"repo/relative/file","line":1,"body":"what is wrong and how you showed it"}],"visual":{"verdict":"looks_right|problem|not_checked","screenshots":[{"path":"path/to/screenshot.png","shows":"what is on screen","verdict":"looks_right|problem"}]}}',
    "```",
    "",
    "`fail` needs at least one in-scope finding that names a defect. `pass` means the proof re-ran and nothing you tried broke the change. `error` means you could not finish the proof (the node went away, a tool or simulator kept failing) and found no defect; the summary says what ran and what stopped you, and the operator re-runs the verification. At most 12 findings and 12 screenshots are kept; `line` may be left out when a finding has no line.",
  ].join("\n");
}

type ParsedVerification = {
  verdict: WorkboardVerificationVerdict;
  summary: string;
  findings: WorkboardNodeVerificationFinding[];
  visual: WorkboardNodeVisualRead;
  /** The reply held no valid report block, as opposed to a report whose verdict is `error`. */
  reportMissing?: true;
};

/** Reads the one verification block of the verifier's last reply; anything else is an `error` verdict. */
export function parseVerificationReply(text: string): ParsedVerification {
  const error = (summary: string): ParsedVerification => ({
    verdict: "error",
    summary,
    findings: [],
    visual: normalizeNodeVisualRead(undefined),
    reportMissing: true,
  });
  const blocks = [...text.matchAll(VERIFICATION_PATTERN)];
  if (blocks.length !== 1) {
    return error(
      blocks.length === 0
        ? `The verifier's last reply has no ${VERIFICATION_FENCE} block.`
        : `The verifier's last reply has ${blocks.length} ${VERIFICATION_FENCE} blocks; exactly one is expected.`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(blocks[0]?.[1] ?? "");
  } catch {
    return error(`The verifier's ${VERIFICATION_FENCE} block is not valid JSON.`);
  }
  if (
    !isRecord(value) ||
    (value.verdict !== "pass" && value.verdict !== "fail" && value.verdict !== "error")
  ) {
    return error(
      `The verifier's ${VERIFICATION_FENCE} block needs a verdict of pass, fail, or error.`,
    );
  }
  return {
    verdict: value.verdict,
    summary:
      typeof value.summary === "string"
        ? (capText(value.summary.trim(), MAX_VERIFICATION_SUMMARY_CHARS) ?? "")
        : "",
    // An unfinished proof names no defect, so it carries no findings.
    findings: value.verdict === "error" ? [] : normalizeVerificationFindings(value.findings),
    visual: normalizeNodeVisualRead(value.visual),
  };
}

/**
 * A detached worktree of `headCommit` in the node clone at `worktreePath`,
 * reused when it is already there. The import removed the ticket worktree and
 * branch, so an imported head is reachable only from a checkout like this.
 */
export async function checkoutDetachedWorktree(
  runtime: WorkboardNodeTicketRuntime,
  target: { nodeId: string; repoPath: string },
  worktreePath: string,
  headCommit: string,
): Promise<void> {
  const current = await runNodeCommand(runtime, target.nodeId, [
    "git",
    "-C",
    worktreePath,
    "rev-parse",
    "HEAD",
  ]).catch(() => undefined);
  if (current === headCommit) {
    return;
  }
  const git = (...args: string[]) =>
    runNodeCommand(runtime, target.nodeId, ["git", "-C", target.repoPath, ...args]);
  if (current !== undefined) {
    await git("worktree", "remove", "--force", worktreePath);
  }
  await git("worktree", "add", "--detach", worktreePath, headCommit);
}

/** Every model the verification could run on refused its session. */
class VerificationModelsRefused extends Error {
  constructor(readonly refusals: WorkboardVerificationModelFailure[]) {
    super(refusals.map((refusal) => `${refusal.model}: ${refusal.error}`).join("; "));
  }
}

async function createVerificationSession(params: {
  runtime: WorkboardNodeTicketRuntime;
  card: WorkboardCard;
  round: ImportedReviewRound;
  range: VerificationRange;
  agentId: string;
  models: readonly string[];
  key: string;
  verifyPath: string;
  projectEnv: Record<string, string> | undefined;
}): Promise<{ sessionKey: string; model: string; refusals: WorkboardVerificationModelFailure[] }> {
  const { card, round, range, models, key, verifyPath, projectEnv } = params;
  const create = (model: string) =>
    params.runtime.request(
      "sessions.create",
      {
        key,
        agentId: params.agentId,
        model,
        // Binds the session's exec host to the node: its shell commands run in the verify worktree.
        execNode: round.target.nodeId,
        cwd: verifyPath,
        displayName: `Verify ${card.title}`.slice(0, 120),
        category: VERIFICATION_SESSION_GROUP,
        message: verificationMessage({ card, round, range, verifyPath, projectEnv }),
      },
      { scopes: ["operator.admin"] },
    );
  // A refused create writes no session, so the next configured model reuses the key. A session
  // whose run then fails to start stays on its model and ends the verification below. Accepted
  // edge: a transport failure after the Gateway committed the create also moves on to the next
  // model, which then takes over that session.
  const refusals: WorkboardVerificationModelFailure[] = [];
  let result: unknown;
  let started: string | undefined;
  for (const model of models) {
    try {
      result = await create(model);
      started = model;
      break;
    } catch (error) {
      refusals.push({ model, error: formatErrorMessage(error) });
    }
  }
  if (started === undefined) {
    throw new VerificationModelsRefused(refusals);
  }
  const record = isRecord(result) ? result : {};
  if (record.runStarted === false) {
    throw new Error(sessionCreateRunError(record));
  }
  const resolved = isRecord(record.resolved) ? record.resolved : {};
  return {
    sessionKey: typeof record.key === "string" && record.key ? record.key : key,
    model:
      typeof resolved.modelProvider === "string" && typeof resolved.model === "string"
        ? `${resolved.modelProvider}/${resolved.model}`
        : started,
    refusals,
  };
}

/** The `error` a verification records when no configured model did its work. */
function notRunResult(
  failures: readonly WorkboardVerificationModelFailure[],
): Pick<
  Extract<WorkboardNodeVerification, { phase: "done" }>,
  "verdict" | "summary" | "findings" | "notRun"
> {
  const list = failures.map((failure) => `${failure.model}: ${failure.error}`).join("; ");
  return {
    verdict: "error",
    summary:
      capText(
        `Verification did not run: ${list}. Re-run it with workboard.cards.verify once a verifier model is available.`,
        MAX_VERIFICATION_SUMMARY_CHARS,
      ) ?? "",
    findings: [],
    notRun: true,
  };
}

const TOOL_RESULT_ROLES = new Set(["toolResult", "tool", "tool_result"]);

/**
 * Why the verifier session's run failed before it did any work, or undefined
 * when it did work or did not fail. Failed: the history's last reply is the
 * run's failure notice (`openclawRunError`, written when the run ended on a
 * provider or model error) or an assistant message that stopped on `error`.
 * No work: no tool result anywhere in the history. A verification runs
 * commands on the node from its first step, so a run that executed nothing
 * never started the proof.
 */
function verifierRunFailure(messages: readonly unknown[]): string | undefined {
  if (
    messages.some((message) => isRecord(message) && TOOL_RESULT_ROLES.has(String(message.role)))
  ) {
    return undefined;
  }
  const last = messages.findLast(
    (message) =>
      isRecord(message) && (message.role === "assistant" || isRecord(message.openclawRunError)),
  );
  if (!isRecord(last)) {
    return undefined;
  }
  const notice = isRecord(last.openclawRunError) ? last.openclawRunError.summary : undefined;
  if (typeof notice === "string" && notice.trim()) {
    return notice.trim();
  }
  if (last.role !== "assistant" || last.stopReason !== "error") {
    return undefined;
  }
  const error =
    typeof last.errorMessage === "string" ? last.errorMessage : lastAssistantReply([last]);
  return error.trim() || "the model run failed";
}

function verificationComment(
  verification: Extract<WorkboardNodeVerification, { phase: "done" }>,
): string {
  const findings = verification.findings.map(
    (finding) =>
      `- \`${finding.path}${finding.line === undefined ? "" : `:${finding.line}`}\` ${finding.body}`,
  );
  return (
    capText(
      [
        `**Verification:** ${verification.verdict}${verification.model ? ` (${verification.model})` : ""}`,
        ...(verification.summary ? ["", verification.summary] : []),
        ...(findings.length > 0 ? ["", ...findings] : []),
      ].join("\n"),
      MAX_COMMENT_BODY_CHARS,
    ) ?? ""
  );
}

/** The agent the verify session key names, `agent:<agentId>:verify-...`; the comment's source. */
function verifierSource(sessionKey: string): `agent:${string}` {
  return `agent:${sessionKey.split(":")[1] ?? "verifier"}`;
}

type NodeVerificationParams = {
  store: WorkboardStore;
  runtime: WorkboardNodeTicketRuntime;
  readSessions: WorkboardLifecycleSessionReader | undefined;
  card: WorkboardCard;
  /** The board's verifiers, read when a failed run falls through to the next model. */
  verifiers: () => Promise<NodeVerifiers | undefined>;
  now: () => number;
  warn: (message: string) => void;
};

/**
 * Records the finished verification, removes its worktree, and posts its
 * comment. The record is what the accept gate reads, so it is written first;
 * a failed comment or removal only warns. Returns false when the card's
 * worktree changed meanwhile and the record found no home.
 */
async function finishNodeVerification(
  params: NodeVerificationParams,
  place: Pick<RunningVerification, "target" | "worktree" | "slot">,
  verification: Extract<WorkboardNodeVerification, { phase: "done" }>,
  verifyPath: string | undefined,
): Promise<boolean> {
  const { store, card } = params;
  // Accepted edge: a crash between this write and the comment below loses the
  // comment; the review cron's schedule is the nudge backstop.
  const recorded = await store.setNodeVerification(card.id, {
    worktreePath: place.worktree.path,
    slot: place.slot,
    verification,
  });
  if (!recorded) {
    params.warn(
      `workboard: verification of card ${card.id} round ${verification.round} was not recorded; its worktree changed while it ran`,
    );
    return false;
  }
  if (verifyPath) {
    await runNodeCommand(params.runtime, place.target.nodeId, [
      "git",
      "-C",
      place.target.repoPath,
      "worktree",
      "remove",
      "--force",
      verifyPath,
    ]).catch((error: unknown) =>
      params.warn(
        `workboard: could not remove the verify worktree ${verifyPath} of card ${card.id}: ${formatErrorMessage(error)}`,
      ),
    );
  }
  const source = verification.sessionKey ? verifierSource(verification.sessionKey) : undefined;
  await store
    .addComment(card.id, { body: verificationComment(verification) }, undefined, source)
    .catch((error: unknown) =>
      params.warn(
        `workboard: could not post the verification comment of card ${card.id}: ${formatErrorMessage(error)}`,
      ),
    );
  return true;
}

/**
 * Opens the verification of an imported round: a detached worktree of its
 * head on the node and a session of the board's verifier agent, on its model,
 * with the node as exec host and the worktree as working directory. A pass
 * after a create whose record was lost adopts the session under the same key
 * while it still runs, instead of sending the brief again. A worktree or
 * create failure ends the verification with an `error` verdict so the card is
 * not held, and removes the worktree the failed start had already added.
 */
async function startNodeVerification(
  params: NodeVerificationParams,
  step: Extract<NodeVerificationStep, { kind: "start" }>,
  fallthrough?: {
    startedAt: number;
    failedModels: WorkboardVerificationModelFailure[];
    reportRetry?: true;
  },
): Promise<"running" | "done"> {
  const { card } = params;
  const { round, slot, verifier } = step;
  const failedModels = fallthrough?.failedModels ?? [];
  // Index-based: each failed model is one configured model, tried in order.
  const models = [verifier.model, ...(verifier.fallbacks ?? [])].slice(failedModels.length);
  const reportRetry = fallthrough?.reportRetry === true;
  const key = verificationSessionKey(card, round, slot, verifier, failedModels.length, reportRetry);
  const verifyPath = path.posix.join(
    round.target.worktreesRoot,
    verificationWorktreeName(card, round.round, slot),
  );
  const startedAt = fallthrough?.startedAt ?? params.now();
  const facts = { round: round.round, headCommit: round.handoff.headCommit, startedAt };
  let session: {
    sessionKey: string;
    model?: string;
    refusals?: WorkboardVerificationModelFailure[];
  };
  let prepared = false;
  // Recorded before the node work so the round's readiness clock runs from this start.
  const starting = await params.store.setNodeVerification(card.id, {
    worktreePath: round.worktree.path,
    slot,
    verification: {
      phase: "running",
      ...facts,
      sessionKey: key,
      path: verifyPath,
      model: models[0] ?? verifier.model,
      ...(failedModels.length > 0 ? { failedModels } : {}),
      ...(reportRetry ? { reportRetry: true as const } : {}),
    },
  });
  if (!starting) {
    params.warn(
      `workboard: verification of card ${card.id} round ${round.round} did not start; the card's worktree changed meanwhile`,
    );
    return "running";
  }
  try {
    const existing = params.readSessions
      ? (await params.readSessions({ sessionKey: key })).sessions[0]
      : undefined;
    if (existing?.hasActiveRun === true) {
      session = { sessionKey: existing.key };
    } else {
      // A clone whose `gc` pruned the head fails the checkout; the run
      // records that as an error for the operator to re-run.
      await checkoutDetachedWorktree(
        params.runtime,
        round.target,
        verifyPath,
        round.handoff.headCommit,
      );
      prepared = true;
      if (reportRetry) {
        // The checkout reuses the first run's worktree, so drop what that run left behind.
        for (const args of [
          ["reset", "--hard", round.handoff.headCommit],
          ["clean", "-fd"],
        ]) {
          await runNodeCommand(params.runtime, round.target.nodeId, [
            "git",
            "-C",
            verifyPath,
            ...args,
          ]);
        }
      }
      session = await createVerificationSession({
        runtime: params.runtime,
        card,
        round,
        range: await verificationRange(params.runtime, round),
        agentId: verifier.agentId,
        models,
        key,
        verifyPath,
        projectEnv: step.projectEnv,
      });
    }
  } catch (error) {
    const refused = error instanceof VerificationModelsRefused;
    await finishNodeVerification(
      params,
      { ...round, slot },
      {
        phase: "done",
        ...facts,
        endedAt: params.now(),
        // A refusal of every model leaves the last one tried.
        model: models.at(refused ? -1 : 0) ?? verifier.model,
        ...(refused
          ? notRunResult([...failedModels, ...error.refusals])
          : {
              verdict: "error" as const,
              summary: `The verification could not start: ${formatErrorMessage(error)}`,
              findings: [],
            }),
      },
      prepared ? verifyPath : undefined,
    );
    return "done";
  }
  const failed = [...failedModels, ...(session.refusals ?? [])];
  const recorded = await params.store.setNodeVerification(card.id, {
    worktreePath: round.worktree.path,
    slot,
    verification: {
      phase: "running",
      ...facts,
      sessionKey: session.sessionKey,
      path: verifyPath,
      model: session.model ?? models[0] ?? verifier.model,
      ...(failed.length > 0 ? { failedModels: failed } : {}),
      ...(reportRetry ? { reportRetry: true as const } : {}),
    },
  });
  if (!recorded) {
    params.warn(
      `workboard: verification session ${session.sessionKey} of card ${card.id} was not recorded; the card's worktree changed while it was created`,
    );
  }
  return "running";
}

/**
 * Settles a running verification once its session has no active run: its
 * last reply's block is the result. A missing or invalid block starts one
 * fresh session on the same model while the round still waits in review; a
 * second one is an `error` verdict with `reportMissing`. A run that failed
 * before doing any work (see `verifierRunFailure`) starts a fresh session on
 * the verifier's next configured model the same way; with none left the
 * record is a not-run `error` naming every model's failure.
 */
async function settleNodeVerification(
  params: NodeVerificationParams,
  step: Extract<NodeVerificationStep, { kind: "settle" }>,
): Promise<"running" | "done"> {
  const { verification } = step;
  if (
    params.readSessions &&
    (await workboardSessionHasActiveRun(params.readSessions, verification.sessionKey))
  ) {
    return "running";
  }
  const history = await params.runtime.request(
    "chat.history",
    { sessionKey: verification.sessionKey, limit: VERIFICATION_HISTORY_LIMIT },
    { scopes: ["operator.read"] },
  );
  const messages = isRecord(history) && Array.isArray(history.messages) ? history.messages : [];
  const { path: verifyPath, failedModels = [], reportRetry, ...running } = verification;
  const failure = verifierRunFailure(messages);
  // The round and verifier a fresh session would run for, while the round still waits on this record.
  const nextRun = async (): Promise<
    Extract<NodeVerificationStep, { kind: "start" }> | undefined
  > => {
    const round = importedReviewRound(params.card);
    const verifiers =
      round?.round === verification.round && round.handoff.headCommit === verification.headCommit
        ? await params.verifiers()
        : undefined;
    const verifier =
      step.slot === "crossVerification" ? verifiers?.crossVerifier : verifiers?.verifier;
    return round && verifier
      ? { kind: "start", round, slot: step.slot, verifier, projectEnv: verifiers?.env }
      : undefined;
  };
  if (failure !== undefined) {
    const failed = [
      ...failedModels,
      { model: verification.model ?? "unknown model", error: failure },
    ];
    const next = await nextRun();
    if (next && 1 + (next.verifier.fallbacks?.length ?? 0) > failed.length) {
      return await startNodeVerification(params, next, {
        startedAt: verification.startedAt,
        failedModels: failed,
        ...(reportRetry ? { reportRetry: true as const } : {}),
      });
    }
    await finishNodeVerification(
      params,
      step,
      { ...running, phase: "done", endedAt: params.now(), ...notRunResult(failed) },
      verifyPath,
    );
    return "done";
  }
  const reply = lastAssistantReply(messages);
  if (!reply.trim() && params.now() - verification.startedAt < VERIFICATION_START_GRACE_MS) {
    return "running";
  }
  const parsed = parseVerificationReply(reply);
  if (parsed.reportMissing && !reportRetry) {
    const next = await nextRun();
    if (next) {
      // A fresh start time: the retry's own session gets the start grace.
      return await startNodeVerification(params, next, {
        startedAt: params.now(),
        failedModels,
        reportRetry: true,
      });
    }
  }
  await finishNodeVerification(
    params,
    step,
    {
      ...running,
      phase: "done",
      endedAt: params.now(),
      ...parsed,
      ...(parsed.reportMissing
        ? {
            summary:
              capText(
                `Verifier proof is missing: no valid report${reportRetry ? " after one retry" : ""}. ${parsed.summary}`,
                MAX_VERIFICATION_SUMMARY_CHARS,
              ) ?? "",
          }
        : {}),
    },
    verifyPath,
  );
  return "done";
}

/** Runs the card's verification step; `done` means the round's verification just finished. */
export async function runNodeVerification(
  params: NodeVerificationParams,
  step: NodeVerificationStep,
): Promise<"running" | "done"> {
  return step.kind === "start"
    ? await startNodeVerification(params, step)
    : await settleNodeVerification(params, step);
}

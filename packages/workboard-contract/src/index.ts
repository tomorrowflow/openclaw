import type { WorkboardBoardInfo } from "./board-info.js";
import type { WorkboardCardSession } from "./card-sessions.js";
import type { WorkboardCardKind, WorkboardPriority, WorkboardStatus } from "./card-vocabulary.js";
import type { WorkboardBoardFeed } from "./feed.js";
import type {
  WorkboardNodeReusedWorktree,
  WorkboardNodeRework,
  WorkboardNodeRound,
} from "./node-rounds.js";
import type { WorkboardNodePreview, WorkboardPreviewSettings } from "./preview.js";
import type { WorkboardProbe } from "./probes.js";
import type { WorkboardSecurityFinding } from "./security.js";
import type { WorkboardSessionsBoardSpec } from "./sessions-board.js";
import type { WorkboardTrustWeek } from "./trust.js";
import type {
  WorkboardNodeVerification,
  WorkboardNodeVisualCheck,
  WorkboardVerifierSettings,
} from "./verification.js";

export * from "./card-vocabulary.js";
export * from "./changelog.js";
export * from "./node-files.js";
export type * from "./node-rounds.js";
export * from "./start-request.js";
export * from "./security.js";
export type * from "./review-decision.js";
export type * from "./preview.js";
export type * from "./verification.js";
export type * from "./card-sessions.js";
export type * from "./board-info.js";
export type * from "./feed.js";
export type * from "./health.js";

export type WorkboardDatabasePortApi<Database, Input> = {
  postgres: string;
  inspectWorkboardPortSource(db: Database): {
    version: number;
    migrationRequired: boolean;
    pendingColumns: Record<string, string[]>;
  };
  admitWorkboardPort(dbPath: string, input?: Input): void;
  WorkboardPortSchemaError: new (message?: string) => Error;
};

/** Built-in launch choices. Persisted execution engines remain an open runtime identifier. */
export const WORKBOARD_EXECUTION_ENGINES = ["codex", "claude"] as const;
export const WORKBOARD_EXECUTION_MODES = ["autonomous", "manual"] as const;
export const WORKBOARD_EXECUTION_STATUSES = [
  "idle",
  "running",
  "review",
  "blocked",
  "done",
] as const;
export const WORKBOARD_EVENT_KINDS = [
  "created",
  "edited",
  "moved",
  "linked",
  "specified",
  "decomposed",
  "claimed",
  "heartbeat",
  "execution_updated",
  "attempt_started",
  "attempt_updated",
  "comment_added",
  "link_added",
  "proof_added",
  "artifact_added",
  "attachment_added",
  "diagnostic",
  "notification",
  "dispatch",
  "orchestration",
  "protocol_violation",
  "archived",
  "unarchived",
  "stale",
] as const;
export const WORKBOARD_ATTEMPT_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "blocked",
  "stopped",
] as const;
export const WORKBOARD_LINK_TYPES = [
  "parent",
  "child",
  "blocks",
  "blocked_by",
  "relates_to",
] as const;
export const WORKBOARD_PROOF_STATUSES = ["passed", "failed", "skipped", "unknown"] as const;
export const WORKBOARD_VERIFICATION_OUTCOMES = ["confirmed", "disputed", "inconclusive"] as const;
export const WORKBOARD_TEMPLATE_IDS = ["bugfix", "docs", "release", "pr_review", "plugin"] as const;
export const WORKBOARD_DIAGNOSTIC_KINDS = [
  "stranded_ready",
  "running_without_heartbeat",
  "blocked_too_long",
  "repeated_failures",
  "missing_proof",
  "orphaned_session",
  "archived_but_active",
] as const;
export const WORKBOARD_DIAGNOSTIC_SEVERITIES = ["warning", "error", "critical"] as const;
export const WORKBOARD_NOTIFICATION_KINDS = ["completed", "failed", "stale"] as const;
export const WORKBOARD_BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export function isValidWorkboardBoardId(value: unknown): value is string {
  return typeof value === "string" && WORKBOARD_BOARD_ID_PATTERN.test(value);
}

export type WorkboardDeleteResult = {
  deleted: boolean;
  referenceUpdates?: Array<{ id: string; previousUpdatedAt: number; updatedAt: number }>;
};

export type WorkboardExecutionEngine = string;
export type WorkboardExecutionMode = (typeof WORKBOARD_EXECUTION_MODES)[number];
export type WorkboardExecutionStatus = (typeof WORKBOARD_EXECUTION_STATUSES)[number];
export type WorkboardEventKind = (typeof WORKBOARD_EVENT_KINDS)[number];
export type WorkboardAttemptStatus = (typeof WORKBOARD_ATTEMPT_STATUSES)[number];
export type WorkboardLinkType = (typeof WORKBOARD_LINK_TYPES)[number];
export type WorkboardProofStatus = (typeof WORKBOARD_PROOF_STATUSES)[number];
export type WorkboardVerificationOutcome = (typeof WORKBOARD_VERIFICATION_OUTCOMES)[number];
export type WorkboardTemplateId = (typeof WORKBOARD_TEMPLATE_IDS)[number];
export type WorkboardDiagnosticKind = (typeof WORKBOARD_DIAGNOSTIC_KINDS)[number];
export type WorkboardDiagnosticSeverity = (typeof WORKBOARD_DIAGNOSTIC_SEVERITIES)[number];
export type WorkboardNotificationKind = (typeof WORKBOARD_NOTIFICATION_KINDS)[number];

export type WorkboardExecution = {
  id: string;
  kind: "agent-session";
  engine?: WorkboardExecutionEngine;
  mode: WorkboardExecutionMode;
  status: WorkboardExecutionStatus;
  model?: string;
  sessionKey?: string;
  runId?: string;
  startedAt: number;
  updatedAt: number;
};

export type WorkboardEvent = {
  id: string;
  kind: WorkboardEventKind;
  at: number;
  fromStatus?: WorkboardStatus;
  toStatus?: WorkboardStatus;
  sessionKey?: string;
  runId?: string;
};

export type WorkboardRunAttempt = {
  id: string;
  status: WorkboardAttemptStatus;
  startedAt: number;
  endedAt?: number;
  engine?: WorkboardExecutionEngine;
  mode?: WorkboardExecutionMode;
  model?: string;
  sessionKey?: string;
  runId?: string;
  error?: string;
  /**
   * Context use at the run's end (draft D16): the prompt tokens of its last
   * model call, from the usage its agent_end messages reported. Absent when the
   * run never replied or ended before this was recorded.
   */
  contextTokens?: number;
};

/**
 * Who wrote a comment: `operator` through the Gateway (Control UI, CLI),
 * `agent:<id>` through the Workboard tools. Absent on Workboard's own notices
 * and on comments written before sources were recorded.
 */
export type WorkboardCommentSource = "operator" | `agent:${string}`;

export type WorkboardComment = {
  id: string;
  body: string;
  createdAt: number;
  updatedAt?: number;
  source?: WorkboardCommentSource;
};

export type WorkboardLink = {
  id: string;
  type: WorkboardLinkType;
  createdAt: number;
  targetCardId?: string;
  title?: string;
  url?: string;
};

export type WorkboardProof = {
  id: string;
  status: WorkboardProofStatus;
  createdAt: number;
  label?: string;
  command?: string;
  url?: string;
  note?: string;
};

/**
 * A checker's optional verdict on a card's result. It never gates completion, changes
 * proof statuses, or affects dependency scheduling.
 */
export type WorkboardVerification = {
  id: string;
  recordedAt: number;
  /** Caller identity Workboard stamped; never taken from the request. */
  checkerId: string;
  /**
   * True when the checker matches the card's assignee, session, or claim owner.
   * False only means no match was found; it does not establish independence.
   */
  checkedOwnWork: boolean;
  /** What was checked, in the checker's words. */
  scope: string;
  outcome: WorkboardVerificationOutcome;
  /** The worker's proof, an artifact, or a run attempt this check covered, when it named one. */
  proofId?: string;
  artifactId?: string;
  runId?: string;
  note?: string;
  url?: string;
};

export type WorkboardArtifact = {
  id: string;
  createdAt: number;
  label?: string;
  url?: string;
  path?: string;
  mimeType?: string;
};

export type WorkboardAttachment = {
  id: string;
  cardId: string;
  createdAt: number;
  fileName: string;
  byteSize: number;
  mimeType?: string;
  note?: string;
};

export type WorkboardWorkerLog = {
  id: string;
  createdAt: number;
  level: "info" | "warning" | "error";
  message: string;
  sessionKey?: string;
  runId?: string;
};

export const WORKBOARD_WORKER_STATES = [
  "idle",
  "running",
  "completed",
  "blocked",
  "violated",
] as const;
export type WorkboardWorkerProtocol = {
  state: (typeof WORKBOARD_WORKER_STATES)[number];
  updatedAt: number;
  detail?: string;
};

export type WorkboardStaleState = {
  detectedAt: number;
  lastSessionUpdatedAt?: number;
  reason: string;
};

export type WorkboardClaim = {
  ownerId: string;
  token: string;
  claimedAt: number;
  lastHeartbeatAt: number;
  expiresAt?: number;
};

export const WORKBOARD_DIAGNOSTIC_ACTION_KINDS = [
  "claim",
  "unblock",
  "promote",
  "reclaim",
  "reassign",
  "add_proof",
  "open_session",
] as const;
export type WorkboardDiagnosticAction = {
  kind: (typeof WORKBOARD_DIAGNOSTIC_ACTION_KINDS)[number];
  label: string;
};

export type WorkboardDiagnostic = {
  kind: WorkboardDiagnosticKind;
  severity: WorkboardDiagnosticSeverity;
  title: string;
  detail: string;
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
  actions: WorkboardDiagnosticAction[];
};

export type WorkboardNotification = {
  id: string;
  kind: WorkboardNotificationKind;
  createdAt: number;
  sequence?: number;
  message: string;
  sessionKey?: string;
  runId?: string;
};

export const WORKBOARD_CHANGED_EVENT = "plugin.workboard.changed";

export type WorkboardChange = {
  epoch: string;
  revision: number;
  cardsRevision?: number;
  sessionsRevision?: number;
  /** Card lists only: the caller's readable Sessions board references. */
  references?: string;
};

export type WorkboardWorkspace = {
  kind: "scratch" | "dir" | "worktree";
  path?: string;
  branch?: string;
  sourcePath?: string;
  sourceBranch?: string;
};

export type WorkboardWorkspaceAccess =
  | { unrestricted: true }
  | { unrestricted: false; roots: string[]; writable: boolean };

/**
 * Bringing a finished node ticket's branch back to the host. `pending` is set
 * by the done report and resumed until the import moves the card to review.
 * `questions` is set by a needs_input report: the card waits in review, and a
 * comment newer than `askedAt` plus a move to todo resumes the same session
 * with the answer. `reviewFrom` and `slotWaitNotedAt` mark Workboard's own
 * notices since, as on a published ticket. `escalatedAt` records that an
 * agent passed this round's questions to the operator; a new round starts
 * without it. `grilling` is set by a grill report: the card waits in review
 * while the operator grills in the grill session (`WorkboardNodeGrill`), until
 * that session hands the result back with `workboard_grill_done` or
 * `workboard.cards.grill.end` ends it.
 */
export type WorkboardNodeHandoff =
  | { phase: "pending"; reportedAt: number }
  | { phase: "grilling"; askedAt: number; slotWaitNotedAt?: number }
  | {
      phase: "questions";
      askedAt: number;
      reviewFrom?: number;
      slotWaitNotedAt?: number;
      escalatedAt?: number;
    }
  | {
      phase: "imported";
      headCommit: string;
      importedAt: number;
      /** The board had a verifier at import, so the round waits for its verification before it can be decided. */
      verify?: true;
      /**
       * The round ran at rung c on a board with a `crossVerifier` at import and
       * is in its sample (every round without `sampleEvery`), so once its
       * verification passed it also waits for the cross-verification.
       */
      crossVerify?: true;
      /**
       * The agent whose move to done accepted the round at rung b; absent when
       * an operator did. `sampled` is set when that agent's verdict was
       * accept: whether the PR is in the human review sample.
       */
      decidedBy?: `agent:${string}`;
      sampled?: boolean;
      /** The board's operator delegate made the operator's decision on this round. */
      delegatedTo?: `agent:${string}`;
      /** The board's operator delegate re-ran this round's verification; it may once per round. */
      reverifiedBy?: `agent:${string}`;
      /**
       * The session that posted the round's newest `Verdict:` comment. Operator
       * reads leave it out until the operator decides the round.
       */
      verdictSessionKey?: string;
    }
  | {
      phase: "published";
      headCommit: string;
      importedAt: number;
      publishedAt: number;
      pullRequestUrl: string;
      /**
       * Card comments up to this time are not review feedback for the next
       * rework round (D56): Workboard's own notices since the publish.
       */
      reviewFrom?: number;
      /** When Workboard noted that the reopened ticket waits for a node-ticket slot. */
      slotWaitNotedAt?: number;
      /**
       * The PR's state on GitHub: set by the publish, then by the PR state
       * sync, which stops reading a merged or closed PR. `checkedAt` is the
       * GitHub read that recorded `state`; a read that finds the same state
       * writes nothing, so an open PR does not churn the card. Merged is a
       * GitHub fact, not the card's accept verdict.
       */
      pullRequest?: {
        state: WorkboardPullRequestState;
        checkedAt: number;
        /** With `merged`: when GitHub merged the PR and the commit it put on the base branch. */
        mergedAt?: number;
        mergeCommit?: string;
        /** What the regression watch found within 7 days of `mergedAt` (D37). */
        regression?: WorkboardMergeRegression;
        /** Workboard merged it itself: an agent's rung c accept, or the operator's or its delegate's accept on a `mergeAccepted` board. */
        autoMerged?: true;
        /**
         * Why the auto-merge passes over this PR, since when; the notice is
         * posted once per reason and head.
         */
        autoMergeWait?: WorkboardAutoMergeWaitRecord;
        /**
         * The head whose failed workflow runs the merge step of a
         * `mergeAccepted` board re-ran; each head is re-run at most once.
         */
        checksRerunHead?: string;
      };
      /**
       * When the PR state sync found the PR in conflict with its base and
       * reopened the ticket for a rework round that merges the base: once per
       * publish, so a rework that cannot resolve it does not loop. A conflict
       * that clears before the round starts ends the round and clears it, so
       * the next conflict reopens the publish again.
       */
      conflictReworkAt?: number;
      /**
       * The conflict reopened the card from done, so its publish was accepted:
       * a conflict that clears at that head before the round starts sends it
       * back to done instead of to backlog.
       */
      conflictReworkFromDone?: true;
    };

/**
 * Why the auto-merge does not merge an accepted PR: the base branch is red
 * (the whole queue halts), the PR's checks failed or never reported, its head
 * is no longer the accepted commit, or its diff touches one of the board's
 * `heldPaths`, which only the operator merges. On a `mergeAccepted` board:
 * `checks_rerun`, the failed jobs were re-run once at this head;
 * `operator_merge`, the operator delegate accepted it and the round's
 * verdict or verification did not pass; `conflict`, the PR conflicts with its
 * base after its one conflict round. `checks_pending` records, without a
 * notice, when the queue first saw a head's checks unfinished;
 * `checks_stuck` is the notice that they still had not finished hours later.
 */
export type WorkboardAutoMergeWait =
  | "base_red"
  | "checks_failed"
  | "checks_rerun"
  | "checks_missing"
  | "checks_pending"
  | "checks_stuck"
  | "conflict"
  | "head_moved"
  | "held_path"
  | "operator_merge";

/**
 * A held-path wait names the PR files that matched the board's `heldPaths`
 * and the head they were read at; a new accepted head is evaluated again. A
 * re-run names the head whose failed jobs it re-ran, so a new head gets one too,
 * and unfinished checks name the head whose checks they are.
 */
export type WorkboardAutoMergeWaitCause =
  | {
      reason: Exclude<
        WorkboardAutoMergeWait,
        "held_path" | "checks_rerun" | "checks_pending" | "checks_stuck"
      >;
    }
  | { reason: "checks_rerun"; headCommit: string }
  | { reason: "checks_pending"; headCommit: string }
  | { reason: "checks_stuck"; headCommit: string }
  | { reason: "held_path"; headCommit: string; paths: string[] };

export type WorkboardAutoMergeWaitRecord = WorkboardAutoMergeWaitCause & { since: number };

/**
 * A merged node ticket PR that broke its base branch: a later commit reverted
 * its merge commit (`revert`), or the merge commit's own CI failed where its
 * parent's passed (`red_main`). `commit` is the reverting commit or the failed
 * merge commit. `demoted` records that the class went from rung c to b
 * because of it. An operator dismisses a false one; the trust KPIs then leave
 * it out, and the demotion stays until the operator promotes the class again.
 */
export type WorkboardMergeRegression = {
  kind: "revert" | "red_main";
  at: number;
  commit: string;
  demoted?: true;
  dismissedAt?: number;
};

/** A node ticket PR's state on GitHub; `draft` is an open draft. */
export type WorkboardPullRequestState = "open" | "draft" | "merged" | "closed";

/**
 * Question rounds a node ticket asked and got answered. `operatorAnswers`
 * counts rounds an operator answered; those are human touches (D53), rounds
 * only agents answered are not.
 */
export type WorkboardNodeQuestions = {
  rounds: number;
  operatorAnswers: number;
};

/**
 * What the round this worktree record started answers: the questions
 * (`answer`) or the review (`rework`), with card comments after `from` as the
 * input. Preparing the launch drops the handoff that held the cutoff, so a
 * retried launch reads it from here.
 */
export type WorkboardNodeFeedback = {
  kind: "answer" | "rework" | "grill";
  from: number;
};

/**
 * A node ticket's grilling: the ticket session hands it off to a normal
 * session of the card's agent on the Gateway, which interviews the operator
 * until both share an understanding of what to build, then hands the result
 * back. `rounds` counts the grill reports. `attachmentId` is the card's
 * `grilling.md` log of each handoff and result. `sessionKey` is the grill
 * session, set once Workboard created it; only that session may hand the
 * result back. `pending` marks the `end` of the grilling for the next round's
 * brief (its result is the log's result entry at `at`). The round's report
 * clears it, so a retried launch still carries it. A done, blocked, or
 * needs_input report closes an open grill.
 */
export type WorkboardNodeGrill = {
  status: "open" | "closed";
  rounds: number;
  attachmentId: string;
  sessionKey?: string;
  pending?: { kind: "end"; at: number };
};

/** A ticket worktree the dispatcher created on a paired node. */
export type WorkboardNodeWorktree = {
  path: string;
  branch: string;
  baseCommit: string;
  handoff?: WorkboardNodeHandoff;
  rework?: WorkboardNodeRework;
  questions?: WorkboardNodeQuestions;
  feedback?: WorkboardNodeFeedback;
  grill?: WorkboardNodeGrill;
  /** Recent rounds, oldest first; kept across rework rounds. */
  rounds?: WorkboardNodeRound[];
  verification?: WorkboardNodeVerification;
  /** The second, independent verification of a rung c round, run after `verification` passed. */
  crossVerification?: WorkboardNodeVerification;
  /**
   * The round runs at rung b or c: its class was there on the board when it
   * launched, so an agent decides it and the import requires its standards
   * self-review. Absent = rung a.
   */
  rung?: WorkboardAgentRung;
  /**
   * When an operator asked to stop the running session. Set before the abort,
   * so the run's end records a stop (card back in todo, worktree kept), not a
   * failure.
   */
  stopRequestedAt?: number;
  /** The review preview of the imported round, on a board with a `preview`. */
  preview?: WorkboardNodePreview;
  /** Set when this launch retried a round in the worktree an earlier launch left. */
  reusedFrom?: WorkboardNodeReusedWorktree;
};

/**
 * Runs the card as a fresh Claude Code session on a paired node instead of a
 * Gateway subagent. The node keeps its own clone; the dispatcher creates one
 * worktree per card under `worktreesRoot` and records it as `worktree`. The
 * finished branch is bundled back into the host clone at `hostRepoPath`.
 */
export type WorkboardExecutionTarget = {
  kind: "node-claude";
  nodeId: string;
  repoPath: string;
  worktreesRoot: string;
  hostRepoPath: string;
  baseRef?: string;
  model?: string;
  /**
   * Worktree-relative dirs the agent writes screenshots into, listed live
   * while it runs. Absent means `docs/screenshots`.
   */
  screenshotDirs?: string[];
  worktree?: WorkboardNodeWorktree;
};

type WorkboardLaunchIdentity = {
  requestedSessionKey: string;
  provisionalRunId: string;
  preparedAt: number;
};

export type WorkboardLaunchState =
  | (WorkboardLaunchIdentity & { phase: "prepared" })
  | (WorkboardLaunchIdentity & {
      phase: "accepted";
      acceptedAt: number;
      acceptedSessionKey: string;
      acceptedRunId?: string;
    })
  | (WorkboardLaunchIdentity & {
      phase: "failed";
      failedAt: number;
      reason: string;
    });

export type WorkboardAutomation = {
  tenant?: string;
  boardId?: string;
  createdByCardId?: string;
  idempotencyKey?: string;
  skills?: string[];
  /**
   * Repo-relative files or directories a node ticket expects to change. Its
   * first round waits while an open node ticket touching an overlapping path
   * has not merged its PR.
   */
  touches?: string[];
  workspace?: WorkboardWorkspace;
  workspaceAccess?: WorkboardWorkspaceAccess;
  target?: WorkboardExecutionTarget;
  maxRuntimeSeconds?: number;
  maxRetries?: number;
  scheduledAt?: number;
  probe?: WorkboardProbe;
  /** Set by an agent's start (`workboard_start`); host-owned, raw metadata cannot set it. */
  agentStart?: WorkboardAgentStart;
  summary?: string;
  /** Written only by workboard_verify; raw metadata patches cannot add entries. */
  verifications?: WorkboardVerification[];
  createdCardIds?: string[];
  dispatchCount?: number;
  lastDispatchAt?: number;
  launch?: WorkboardLaunchState;
  /** Set on a card the SecObserve poll created; see `WorkboardSecurityFinding`. */
  security?: WorkboardSecurityFinding;
};

export type WorkboardBoardMetadata = {
  id: string;
  kind?: "cards" | "sessions";
  sessions?: WorkboardSessionsBoardSpec;
  name?: string;
  description?: string;
  icon?: string;
  color?: string;
  automationJobId?: string;
  defaultWorkspace?: WorkboardWorkspace;
  orchestration?: WorkboardOrchestrationSettings;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
};

export type WorkboardBoardSummary = Omit<WorkboardBoardMetadata, "createdAt" | "updatedAt"> & {
  total: number;
  active: number;
  archived: number;
  byStatus: Partial<Record<WorkboardStatus, number>>;
  updatedAt?: number;
};

export type WorkboardOrchestrationSettings = {
  autoDecompose?: boolean;
  autoDecomposePerDispatch?: number;
  /** Running or claimed cards one owner may hold while starting a card on this board. Default 1. */
  maxActivePerOwner?: number;
  defaultAssignee?: string;
  orchestratorProfile?: string;
  /**
   * The board's ID key (`LIN`): new cards are numbered `<key>-<release>.<NN>`
   * and carry that ID in their title. A spec card opens the next release as
   * `.00`; other cards continue the highest release. Operator-set only.
   */
  key?: string;
  /**
   * Project boards name their node target once: new cards on the board copy
   * it unless they bring their own target, a non-scratch workspace, or a
   * linked session. Operator-set only; agent board tools cannot write it.
   */
  defaultTarget?: Omit<WorkboardExecutionTarget, "worktree">;
  /**
   * Label routes ahead of `defaultTarget`: a new card takes the target of the
   * first route sharing one of its labels, under the same skip rules. Each
   * label belongs to at most one route. Operator-set only.
   */
  targetRoutes?: WorkboardTargetRoute[];
  /**
   * Trust-ladder rung per task class (`class:<name>` label, keyed without the
   * prefix). A class not listed is at rung a. Operator-set only.
   */
  classRungs?: Record<string, WorkboardClassRung>;
  /**
   * One-way-door paths (FAC-09): a PR whose diff touches one, by any class,
   * is never auto-merged at rung c and waits for the operator's own merge.
   * Repo-relative files or directories; a trailing `/` holds the directory
   * alone, otherwise the entry holds that file and the directory of that
   * name. Operator-set only.
   */
  heldPaths?: string[];
  /**
   * FAC-79: Workboard merges the PR of every round the operator or the
   * board's `operatorDelegate` accepted since `mergeAcceptedSince`, the way it
   * merges a rung c accept: it marks a draft ready, waits for the PR's checks,
   * re-runs failed GitHub Actions runs once, and leaves a base conflict to the
   * conflict rework round. The delegate's accept merges only when the round's
   * verdict was accept and its verification passed. An agent's own accept
   * merges only at rung c, as without it. `heldPaths` still hold. Absent = only
   * rung c accepts merge. Operator-set only.
   */
  mergeAccepted?: true;
  /** When the operator turned `mergeAccepted` on; set by Workboard, not by a caller. */
  mergeAcceptedSince?: number;
  /**
   * The independent verification run on each imported round: a session of
   * `agentId` on `model` (`provider/model`) that re-runs the ticket's proof on
   * its node and tries to break the change. Absent = no verification.
   * Operator-set only.
   */
  verifier?: WorkboardVerifierSettings;
  /**
   * A second, independent verifier for rounds that ran at rung c: it runs
   * after `verifier` passed, and an agent's accept at c needs both to pass.
   * Needs `verifier`. Rounds at a or b never run it. Operator-set only.
   */
  crossVerifier?: WorkboardVerifierSettings;
  /**
   * Runs each node ticket's imported round on its node while the card waits
   * in review and serves it on the tailnet. Absent = no previews.
   * Operator-set only.
   */
  preview?: WorkboardPreviewSettings;
  /**
   * The project's non-secret variables (a self-hosted service's URL, a model
   * name): every node ticket brief and verification brief lists them, and the
   * review preview's `up` gets them as environment under `preview.env`, which
   * wins on a shared name. Board reads carry the values, so a credential
   * belongs in `preview.env`. Operator-set only.
   */
  env?: Record<string, string>;
  /** Projects the board's cards into a chat channel. Absent or null = no feed. Operator-set only. */
  feed?: WorkboardBoardFeed;
  /**
   * The agent that decides rounds for the operator on this board: a round the
   * operator decides (its class at rung a, or it ran before its class reached
   * b) treats this agent's move as the operator's. Absent or null = only the
   * operator decides them. Operator-set only.
   */
  operatorDelegate?: WorkboardOperatorDelegate;
  /**
   * The agent that may start this board's node tickets, through the start
   * queue, within a daily ceiling. Absent or null = only the operator starts
   * them. Operator-set only.
   */
  agentStarts?: WorkboardAgentStarts;
} & WorkboardBoardInfo;

/**
 * A board's agent start ceiling (FAC-34): `agentId` may start up to `perDay`
 * node tickets in any rolling 24 hours, each of a class at one of `rungs`
 * (a class without a rung is at a).
 */
export type WorkboardAgentStarts = {
  agentId: string;
  perDay: number;
  rungs: WorkboardRung[];
};

/** The agent whose start request first started a node ticket, and when it asked. */
export type WorkboardAgentStart = {
  agentId: string;
  requestedAt: number;
};

/**
 * A board's operator delegate. `automationJobId` is the delegate's job, run
 * when a round it may decide gets its verdict.
 */
export type WorkboardOperatorDelegate = {
  agentId: string;
  automationJobId?: string;
};

/**
 * The trust ladder: at rung a the operator decides every round; at b a
 * standards reviewer runs in the ticket session and an agent may accept the
 * ticket; c keeps b's review and agent decision for classes trusted to merge
 * their own PRs.
 */
export type WorkboardRung = "a" | "b" | "c";

/** The rungs where an agent decides a round. */
export type WorkboardAgentRung = Exclude<WorkboardRung, "a">;

/** Whether an agent decides a round at this rung; absent is rung a. */
export function workboardAgentDecides(rung: WorkboardRung | undefined): rung is WorkboardAgentRung {
  return rung === "b" || rung === "c";
}

/**
 * A class's rung. `sampleEvery` (default 3) is the share of agent-accepted
 * PRs a human reads: 1 in `sampleEvery`, chosen by the card.
 */
export type WorkboardClassRung = {
  rung: WorkboardRung;
  sampleEvery?: number;
  /**
   * Epoch ms when the class last changed rung. The store stamps it when a
   * save changes the rung and carries it otherwise; an explicit value
   * backfills it.
   */
  since?: number;
};

export type WorkboardTargetRoute = {
  labels: string[];
  target: Omit<WorkboardExecutionTarget, "worktree">;
  /**
   * More nodes for the route, tried in order after `target`. A routed card
   * starts on the first of these nodes with a free slot and stays on it once
   * it has a worktree. Needs `maxConcurrent`.
   */
  alternateTargets?: Omit<WorkboardExecutionTarget, "worktree">[];
  /**
   * How many of the route's node tickets may run at once on each of its
   * nodes, within the plugin's node-ticket pool. A ticket counts toward it
   * while its labels match the route and it runs on that node.
   */
  maxConcurrent?: number;
};

export type WorkboardNotificationSubscription = {
  id: string;
  boardId: string;
  cardId?: string;
  sessionKey?: string;
  runId?: string;
  target?: string;
  eventKinds?: WorkboardNotificationKind[];
  lastEventAt?: number;
  lastEventId?: string;
  lastEventSequence?: number;
  deliveredEventIds?: string[];
  createdAt: number;
  updatedAt: number;
};

export type WorkboardMetadata = {
  attempts?: WorkboardRunAttempt[];
  comments?: WorkboardComment[];
  links?: WorkboardLink[];
  proof?: WorkboardProof[];
  artifacts?: WorkboardArtifact[];
  attachments?: WorkboardAttachment[];
  workerLogs?: WorkboardWorkerLog[];
  workerProtocol?: WorkboardWorkerProtocol;
  automation?: WorkboardAutomation;
  claim?: WorkboardClaim;
  diagnostics?: WorkboardDiagnostic[];
  notifications?: WorkboardNotification[];
  templateId?: WorkboardTemplateId;
  archivedAt?: number;
  stale?: WorkboardStaleState;
  lifecycleStatusSourceUpdatedAt?: number;
  failureCount?: number;
};

export type WorkboardCard = {
  id: string;
  title: string;
  notes?: string;
  status: WorkboardStatus;
  priority: WorkboardPriority;
  labels: string[];
  /** Absent on a task. Changeable until the card first starts. */
  kind?: WorkboardCardKind;
  /** The board-assigned ID `<key>-<release>.<seq>`; set only on a board with a key. */
  release?: number;
  seq?: number;
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  sourceUrl?: string;
  execution?: WorkboardExecution;
  position: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  events?: WorkboardEvent[];
  metadata?: WorkboardMetadata;
  /** Host-owned: only Workboard's own start paths set it; card updates, agent tools, and creates cannot. */
  startRequest?: import("./start-request.js").WorkboardStartRequest;
  /** Host-owned: the card's review decisions, oldest first, written only where Workboard records one. */
  reviewDecisions?: import("./review-decision.js").WorkboardReviewDecision[];
};

/**
 * Where a card stands, for an operator who does not follow each step.
 * Derived from recorded facts on operator reads and never stored. `since` is
 * when the card entered the stage; stages read from card events lack it once
 * the event aged out. An imported round is `verifying` or `reviewing` while
 * its verification or the board automation's verdict is outstanding, and
 * `awaiting_review` once the operator can decide it. `review_incomplete` is a
 * round that never got them within the deadline; the operator may decide it.
 */
export type WorkboardCardStage =
  | { kind: "queued"; since: number }
  | { kind: "running"; since?: number; nodeId?: string; reworkRound?: number; attempt?: number }
  | { kind: "questions"; since: number; escalatedAt?: number }
  | { kind: "grilling"; since: number; round: number }
  | { kind: "verifying"; since: number }
  | { kind: "reviewing"; since: number }
  | { kind: "review_incomplete"; since: number; missing: Array<"verification" | "verdict"> }
  | { kind: "awaiting_review"; since: number }
  | {
      kind: "published";
      since: number;
      pullRequestUrl: string;
      reworkRound: number;
      /** Absent until the publish or the PR state sync recorded it. */
      pullRequestState?: WorkboardPullRequestState;
    }
  | { kind: "blocked"; since?: number }
  | { kind: "review"; since?: number }
  | { kind: "done"; since?: number };

/**
 * A card as Gateway operator reads return it; `stage` is absent for idle
 * statuses. `rounds` copies a node ticket's round facts out of its worktree
 * record, which the Control UI never reads.
 */
/**
 * When a node ticket round's verification ran and the board automation's
 * verdict arrived, oldest round first. Derived on operator reads and never
 * stored; it carries times only, so blind review hides nothing it shows.
 * Rounds published before the times were recorded lack the verification.
 */
export type WorkboardRoundReviewTimes = {
  round: number;
  importedAt: number;
  verification?: { startedAt: number; endedAt?: number };
  verdictAt?: number;
};

export type WorkboardOperatorCard = WorkboardCard & {
  stage?: WorkboardCardStage;
  /** Every recorded session of the card, oldest round first. */
  sessions?: WorkboardCardSession[];
  rounds?: WorkboardNodeRound[];
  reviewTimes?: WorkboardRoundReviewTimes[];
  /** A node ticket's draft PR, from its publish on; kept while rework rounds run. */
  pullRequestUrl?: string;
  /** The newest round pushed to `pullRequestUrl`'s branch; it and earlier rounds are on GitHub. */
  publishedRound?: number;
  /** A node ticket's grilling, from its first handoff on; the interview stays in its grill session. */
  grill?: Pick<WorkboardNodeGrill, "status" | "rounds" | "attachmentId" | "sessionKey">;
  /**
   * The imported round's visual check once its verification finished, at
   * every rung: `check` is the operator's, absent while the round waits for
   * one. The verifier's own read stays out of operator reads until then.
   */
  visualCheck?: { round: number; check?: WorkboardNodeVisualCheck };
  /** A node ticket's review preview, from its start until the card leaves review. */
  preview?: WorkboardNodePreview;
};

/** One file's diff in one node ticket round, read from the host clone. */
export type WorkboardChangeDiffResult = { diff: string; truncated: boolean };

export type WorkboardCardCursor = {
  position: number;
  createdAt: number;
  id: string;
};

export type WorkboardListResult = {
  cards: WorkboardCard[];
  statuses: readonly WorkboardStatus[];
  nextCursor?: WorkboardCardCursor;
};
export {
  createDefaultWorkboardSessionsBoardSpec,
  normalizeWorkboardSessionsBoardSpec,
  patchWorkboardSessionsBoardSpec,
} from "./sessions-board.js";
export type {
  WorkboardSessionFacts,
  WorkboardSessionPlacement,
  WorkboardSessionsBoard,
  WorkboardSessionsBoardMoveResult,
  WorkboardSessionsBoardRead,
  WorkboardSessionsBoardRevision,
  WorkboardSessionsBoardSpec,
  WorkboardSessionsBoardView,
  WorkboardSessionsColumn,
  WorkboardSessionsColumnMatch,
  WorkboardSessionsObserverHealth,
} from "./sessions-board.js";
export type * from "./probes.js";

export type * from "./trust.js";

/** One card as a Factory overview row: what it is and where it stands. */
export type WorkboardOverviewCard = {
  cardId: string;
  boardId: string;
  title: string;
  /** The operator summary (`metadata.automation.summary`), when the card has one. */
  summary?: string;
  stage?: WorkboardCardStage;
};

/**
 * Why a card waits on the operator: a review only the operator may decide, a
 * PR an agent accepted into the human review sample, questions passed to the
 * operator (or with no automation job to answer them), a grilling question
 * only the operator answers, a block, or a PR the merge queue leaves to the
 * operator: it touches a held path, the operator delegate's accept did not
 * earn a merge (`operator_merge`), or it still conflicts after its conflict
 * round (`conflict`).
 */
export type WorkboardOverviewWaitReason =
  | "decide"
  | "sampled"
  | "questions"
  | "grilling"
  | "blocked"
  | "held_path"
  | "operator_merge"
  | "conflict";

export type WorkboardOverviewWaiting = WorkboardOverviewCard & {
  reason: WorkboardOverviewWaitReason;
  /** Absent when the card entered the wait before its newest 50 events. */
  waitingSince?: number;
  /** With `held_path`: the PR files that matched the board's `heldPaths`. */
  heldPaths?: string[];
  /** With a merge queue wait: the PR to merge or rework by hand. */
  pullRequestUrl?: string;
};

/** A card waiting on the factory: queued, running, or with an agent to review, answer, or reopen it. */
export type WorkboardOverviewInFlight = WorkboardOverviewCard & {
  /** Node tickets only: the paired node, the rework round, and the last run's turn-end context. */
  nodeId?: string;
  round?: number;
  contextTokens?: number;
};

export type WorkboardOverviewShipped = WorkboardOverviewCard & {
  shippedAt: number;
  pullRequestUrl?: string;
  /** Node tickets only: review rounds published, and who accepted the latest. */
  rounds?: number;
  decidedBy?: "agent" | "operator";
  /** Whether an agent-accepted PR is in the human review sample. */
  sampled?: boolean;
  /**
   * The agent's shadow verdict on an operator-decided round. Whether the
   * operator agreed shows only once a later rework round does or does not
   * follow, so the trust KPIs score it, not this row.
   */
  shadowVerdict?: "accept" | "rework";
};

export type WorkboardOverviewInsight = WorkboardOverviewCard & {
  label: "gardener" | "architecture";
  createdAt: number;
};

/**
 * The Factory overview: a read-time projection of the operator's cards, never
 * stored. Rows and `open` leave out archived cards and cards on archived
 * boards; `week` counts as `workboard.cards.trust` does. A pending agent
 * verdict never shows.
 */
export type WorkboardOverviewResult = {
  /** The board read, or `all`. */
  boardId: string;
  generatedAt: number;
  /** Oldest wait first. */
  needsYou: WorkboardOverviewWaiting[];
  /** Longest in its stage first. */
  inFlight: WorkboardOverviewInFlight[];
  /** Shipped in the last 7 days, newest first. */
  shipped: WorkboardOverviewShipped[];
  /** Open backlog cards labeled `gardener` or `architecture`, newest first. */
  insights: WorkboardOverviewInsight[];
  /** Unarchived cards per status, `done` excluded. */
  open: Partial<Record<WorkboardStatus, number>>;
  /** The current week of the trust KPIs (`workboard.cards.trust`). */
  week: WorkboardTrustWeek;
};

/** `workboard.transcriptViewer`: the transcript viewer's loopback port on the Gateway host, or null when unset. */
export type WorkboardTranscriptViewerResult = { port: number | null };

/** `workboard.officeViewer`: the office viewer's loopback port on the Gateway host, or null when unset. */
export type WorkboardOfficeViewerResult = { port: number | null };

/** `workboard.architectureViewer`: the architecture viewer's loopback port on the Gateway host, or null when unset. */
export type WorkboardArchitectureViewerResult = { port: number | null };

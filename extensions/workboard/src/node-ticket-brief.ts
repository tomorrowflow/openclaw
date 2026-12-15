import type {
  WorkboardCard,
  WorkboardCardKind,
  WorkboardNodeGrill,
  WorkboardNodeWorktree,
} from "@openclaw/workboard-contract";
import { cardTitleKey } from "./card-lookup.js";
import { grillEndFromLog } from "./node-ticket-grill.js";
import { cutReportText, REPORT_FENCE } from "./node-ticket-report.js";
import {
  nodeTicketBaseRef,
  nodeTicketMidRoundComments,
  nodeTicketReviewComments,
  nodeTicketTarget,
} from "./node-ticket.js";
import { publishedReviewRounds } from "./review-decisions.js";
import { reviewVerdictOf } from "./review-readiness.js";

// Comments are capped at 8000 chars on write, so this bounds the brief's feedback section.
const REWORK_FEEDBACK_MAX_ENTRIES = 5;

// A run error is a system message; the brief quotes this much of it.
const PREVIOUS_ERROR_MAX_CHARS = 300;

// Cards whose deliverable is a document, not code, so they skip the code self-review.
const DOCUMENT_KINDS: ReadonlySet<WorkboardCardKind> = new Set(["spec", "prototype", "research"]);

/** The end of the grilling a resumed round carries out, with the grill session's result. */
function grillSection(grill: WorkboardNodeGrill, log: string | undefined): string[] {
  const pending = grill.pending;
  if (!pending || grill.status !== "closed") {
    return [];
  }
  const end = log === undefined ? undefined : grillEndFromLog(log, pending.at);
  return [
    "## Grilling ended",
    "The grilling you handed off ended. Its result is below and in the card's grilling log (`grilling.md`).",
    "",
    ...(!end
      ? ["The result could not be read from the grilling log."]
      : !end.result
        ? ["The grilling ended without a result; carry out the ticket with what you know."]
        : end.by === "ended by the operator"
          ? [
              "The operator ended the grilling, so the result is the grill session's last reply. It may be an open question rather than a decision; do not treat a question in it as settled. Carry out what it decides, and end with `needs_input` for a question that blocks the ticket.",
              "",
              "Result:",
              "",
              end.result,
            ]
          : ["Result:", "", end.result]),
    "",
    "Now carry out the ticket with that result and end with `done`, `blocked`, or `needs_input`. Do not start another grilling unless something new and blocking comes up.",
    "",
  ];
}

/**
 * The published round's rework verdict in full. The review feedback leaves verdicts out,
 * yet an operator's rework comment often only points at it ("rework as recommended").
 */
function reworkVerdictSection(card: WorkboardCard): string[] {
  const verdictAt = publishedReviewRounds(card).at(-1)?.verdictAt;
  const verdict = card.metadata?.comments?.find(
    (comment) => comment.createdAt === verdictAt && reviewVerdictOf(comment) === "rework",
  );
  if (!verdict) {
    return [];
  }
  return [
    "### The reviewer's verdict",
    "The board's reviewer posted this on the round you are reworking. Where the review feedback says otherwise, follow the feedback.",
    "",
    verdict.body.trim(),
    "",
  ];
}

/**
 * How the earlier launch of a retried round ended and what it left in the
 * worktree this run continues in. Only a retry records `reusedFrom`; a planned
 * resume (answers, grilling result) has its own section above.
 */
function previousAttemptSection(card: WorkboardCard, worktree: WorkboardNodeWorktree): string[] {
  const reused = worktree.reusedFrom;
  if (!reused) {
    return [];
  }
  const attempt = card.metadata?.attempts?.at(-1);
  const error = attempt?.error?.replace(/\s+/g, " ").trim();
  const ended =
    attempt?.status === "stopped"
      ? ["An earlier run of this round was stopped."]
      : attempt?.status === "failed" || attempt?.status === "blocked"
        ? error
          ? [
              "An earlier run of this round failed with this error:",
              "",
              `> ${cutReportText(error, PREVIOUS_ERROR_MAX_CHARS)}`,
            ]
          : ["An earlier run of this round failed."]
        : ["An earlier run of this round ended before its work was imported."];
  const more = reused.dirtyCount - reused.dirtyPaths.length;
  return [
    "## Previous attempt",
    ...ended,
    "",
    `This run continues in the worktree it left: HEAD ${reused.headCommit}, ${reused.commitsSinceBase} commit(s) since the base ${worktree.baseCommit}, and ${reused.dirtyCount === 0 ? "no uncommitted changes." : `${reused.dirtyCount} uncommitted path(s):`}`,
    ...reused.dirtyPaths.map((dirtyPath) => `- \`${dirtyPath}\``),
    ...(more > 0 ? [`- and ${more} more`] : []),
    "",
    `Inspect that work first (\`git log ${worktree.baseCommit}..HEAD\`, \`git status\`, \`git diff\`) and continue from it. Do not start over or discard it unless it is wrong for the ticket.`,
    "",
  ];
}

/** The board's project variables and how the session gets them, which differs per session kind. */
export function projectEnvSection(env: Record<string, string> | undefined, how: string): string[] {
  const entries = Object.entries(env ?? {});
  if (entries.length === 0) {
    return [];
  }
  return [
    "## Project environment",
    `The operator set these variables for this project. They are not secrets. ${how} Do not commit the values unless the ticket asks for them.`,
    "",
    "```",
    ...entries.map(([name, value]) => `${name}=${value}`),
    "```",
    "",
  ];
}

/** The message that starts or resumes a node ticket session: the round's input and the turn contract. */
export function buildNodeTicketMessage(params: {
  card: WorkboardCard;
  worktree: WorkboardNodeWorktree;
  context: string;
  /** The grilling log while an end is pending; undefined when it is gone. */
  grillLog: string | undefined;
  projectEnv: Record<string, string> | undefined;
}): string {
  const round = params.worktree.feedback;
  const answering = round?.kind === "answer";
  // Kept until this round's report is imported, so a retried launch carries it too.
  const grill = round?.kind === "grill" ? params.worktree.grill : undefined;
  const rework = answering || round?.kind === "grill" ? undefined : params.worktree.rework;
  // The card still carries its published or questions record when the round
  // starts. A retried launch lost that record, so it reads the comments after
  // the carried cutoff, leaving out Workboard's own notices (no source).
  const handoffPhase = nodeTicketTarget(params.card)?.worktree?.handoff?.phase;
  const comments =
    handoffPhase === "published" || handoffPhase === "questions"
      ? nodeTicketReviewComments(params.card)
      : round
        ? (params.card.metadata?.comments ?? []).filter(
            (comment) => comment.createdAt > round.from && comment.source !== undefined,
          )
        : [];
  const feedback = rework || answering ? comments.slice(-REWORK_FEEDBACK_MAX_ENTRIES) : [];
  const midRound =
    rework || answering
      ? nodeTicketMidRoundComments(params.card).slice(-REWORK_FEEDBACK_MAX_ENTRIES)
      : [];
  // A first round has no feedback round, so the operator's and agents' notes
  // written before it started would reach it only through the shortened list.
  const beforeStart =
    !round && !handoffPhase
      ? (params.card.metadata?.comments ?? [])
          .filter((comment) => comment.source !== undefined)
          .slice(-REWORK_FEEDBACK_MAX_ENTRIES)
      : [];
  // Every code round reviews itself, whatever its rung; the import requires the
  // review only where an agent decides (rung b or c), so a rung a round
  // launched with an older brief is not blocked.
  const selfReview = !DOCUMENT_KINDS.has(params.card.kind ?? "task");
  // The range the host import checks with `git diff --check` (node-ticket-handoff.ts). A
  // legacy rework without startCommit is checked from the host head, a subset of this range.
  const checkFrom = params.worktree.rework?.startCommit ?? params.worktree.baseCommit;
  const ticketKey = cardTitleKey(params.card.title);
  return [
    `Work on this ticket: ${params.card.title}`,
    "",
    ...(grill ? grillSection(grill, params.grillLog) : []),
    ...(answering
      ? [
          "## Answers to your questions",
          `You stopped with open questions. Continue the ticket in the same worktree with the answers ${feedback.length > 0 ? "below" : "in the recent comments below"}.`,
          "",
          ...(feedback.length > 0
            ? [feedback.map((comment) => comment.body.trim()).join("\n\n---\n\n"), ""]
            : []),
        ]
      : []),
    ...(rework
      ? [
          `## Review rework, round ${rework.round}`,
          `This ticket already has a draft PR: ${rework.pullRequestUrl}. The worktree starts at the PR branch tip, including commits a reviewer pushed. Address the review feedback ${feedback.length > 0 ? "below" : "in the recent comments below"} with new commits on top; never rewrite or drop existing commits.`,
          "Address every finding and ask in it, not only the first line or the verdict's headline. In the report's `summary`, list each one with the commit that addresses it, or why you left it.",
          ...(rework.baseConflict
            ? [
                `The draft PR ${rework.pullRequestUrl} no longer merges into its base branch ${nodeTicketBaseRef(nodeTicketTarget(params.card) ?? {})}. Merge it into this branch as a new merge commit first, resolve the conflicts keeping both sides' intent, and re-run the ticket's proof on the merged result.`,
              ]
            : []),
          "",
          ...(feedback.length > 0
            ? [
                "### Review feedback",
                "The Recent comments list further down shortens long comments; this is the full text.",
                "",
                feedback.map((comment) => comment.body.trim()).join("\n\n---\n\n"),
                "",
              ]
            : []),
          ...reworkVerdictSection(params.card),
        ]
      : []),
    ...(beforeStart.length > 0
      ? [
          "### Comments on this ticket",
          "Written before this round started. The Recent comments list further down shortens long comments; this is the full text. Take every ask in them into account.",
          "",
          beforeStart.map((comment) => comment.body.trim()).join("\n\n---\n\n"),
          "",
        ]
      : []),
    ...(midRound.length > 0
      ? [
          "### Operator comments from your previous round",
          "The operator wrote these while your previous round ran, so it never saw them. Take them into account too.",
          "",
          midRound.map((comment) => comment.body.trim()).join("\n\n---\n\n"),
          "",
        ]
      : []),
    ...previousAttemptSection(params.card, params.worktree),
    ...projectEnvSection(
      params.projectEnv,
      "They are already set in this session's environment (the worktree's git-ignored `.claude/workboard.env`, loaded when the session starts), so run commands without a variable prefix.",
    ),
    "## Turn contract",
    `- Your working directory is the ticket worktree ${params.worktree.path} on branch ${params.worktree.branch}. Stay inside it.`,
    // Claude Code loads CLAUDE.md, not AGENTS.md; without this line a session guesses the
    // project's commands (LIN-3.22 made a venv in /tmp the node's permissions refuse).
    "- Before you start, read the repository's AGENTS.md in full: it names the install, test, lint and format commands, and you use them as written. The worktree is a fresh checkout without a virtualenv, `node_modules` or build output; set up what the commands need with the install command AGENTS.md names, inside the worktree (a `.venv`, for example), never in `/tmp` or another checkout. A command this node refuses cannot be approved by an operator comment: use the documented form, or report `blocked` naming the refused command.",
    "- Commit your work on this branch. Never push, add remotes, or change other branches.",
    ...(ticketKey
      ? [
          `- Name the ticket ID ${ticketKey} in your commit messages, so the PR shows which ticket it delivers.`,
        ]
      : []),
    "- Change files with your Edit and Write tools, not with shell redirection, `sed -i`, or scripts that rewrite files: review findings are traced to the edit that wrote each line, and only tool edits are recorded. Commands that generate files, such as formatters, code generators, and lockfile updates, are fine.",
    `- Before a \`done\` report, leave the worktree clean (\`git status --porcelain\` prints nothing) and make \`git diff --check ${checkFrom}..HEAD\` pass: commit what belongs in the change, delete scratch files, and fix whitespace errors in a new commit. The import refuses either and blocks the card.`,
    "- Do not end the turn while a background job is still running; wait for it or stop it.",
    "- If something needs a decision you cannot make from the ticket and the repository, stop and ask; propose a default.",
    // implement is user-invoked only (disable-model-invocation), so the session reads it; the
    // node profile ships it with tdd and code-review in ~/.claude/skills.
    `- To change code, read \`~/.claude/skills/implement/SKILL.md\` and follow it; it calls the \`tdd\` and \`code-review\` skills. This ticket is its spec; there is no issue tracker to fetch from or label. When \`code-review\` asks for a fixed point, it is \`${checkFrom}\`.`,
    ...(selfReview
      ? [
          `- Before a \`done\` report, run the \`deslop\` skill over \`${checkFrom}..HEAD\`, then the \`code-review\` skill from \`${checkFrom}\` with this ticket as its spec. Its Standards axis reads the repository's CODING_STANDARDS.md. Address the findings of both axes and report every one in \`review.items\`: a repo-relative \`path\`, a 1-based \`line\`, the \`rule\` (the CODING_STANDARDS.md section it breaks, \`spec: <quoted ticket line>\`, or the baseline smell's name), a one-line \`body\`, and \`fixed\` true or false, plus a \`note\` on any you left. A review with no findings sends \`"items":[]\`. For a finding you left, \`line\` is its line number in the file at your final commit (HEAD): re-check it after the last commit. A \`done\` report without \`review\` blocks the card.`,
        ]
      : []),
    "- End your final message with exactly one report block:",
    "",
    "```" + REPORT_FENCE,
    `{"outcome":"done|blocked|needs_input|grill","headline":"1-3 plain sentences for the operator","summary":"what changed and why","proof":[{"command":"…","status":"passed|failed|skipped","note":"…"}],${selfReview ? '"review":{"items":[{"path":"…","line":1,"rule":"…","body":"…","fixed":true}],"note":"…"},' : ""}"questions":["…"],"decisions":[{"ts":"…","phase":"…","decision":"…","why":"…","evidence":"…","result":"…"}]}`,
    "```",
    "",
    "Its text fields are Markdown. The `headline` of a `done` report replaces the card's summary on the board: say what changed and why in plain words. Use `done` only when the work is committed and its proof passed. Use `needs_input` for one or two open questions a comment can answer, each with your proposed default; the answers come back as the next turn of this session. Use `blocked` for anything else that stops you.",
    "Use `grill` when the ticket needs a back-and-forth with the operator to align on what to build (specification, scope, domain terms), and instead of `needs_input` when you have three or more questions or one question's answer changes another; any ticket may grill, not only a spec. Do not grill in this session: Workboard hands the grilling to a new session where the operator answers. Write the handoff for that session in `summary`, in readable Markdown: what you researched (facts, files, decisions already fixed), what is settled, the open frontier, and the first question with your recommended answer. When the grilling ends, this session resumes with its result.",
    'The `summary` of a `done` report is posted as a card comment, so write it as sections the operator can scan: `**What:**` then a `- ` list of the changes, `**Why:**` in a sentence or two, and `**Notes:**` only for follow-ups or anything left open. The proof is recorded from `proof`; don\'t repeat it. Each question is one line, `**Q<n> – <title>:** <question> ➡️ <your proposed default>`, worded so "yes" accepts the default. Use inline code for paths, commands, and identifiers; no headings.',
    "`decisions` is your decision trail for this turn, so the operator sees what you decided without reading the session: one row per decision point or checkpoint (a fork you chose, a unit you verified, a pivot or revert, a blocker), at most 30, not one per step. Each cell is one short line of plain words, not Markdown; `ts` is the time, `phase` a word like plan, build, verify, or fix; `evidence` is a pointer (a commit SHA, `file:line`, or a command), never a paragraph.",
    "Proof entries describe the final state. Any `failed` entry blocks a `done` report, so a test you ran red before the fix goes in the note of its passing entry, not in an entry of its own.",
    "",
    params.context,
  ].join("\n");
}

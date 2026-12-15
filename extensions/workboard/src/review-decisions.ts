import { randomUUID } from "node:crypto";
import type {
  WorkboardAgentRung,
  WorkboardAutomation,
  WorkboardCard,
  WorkboardComment,
  WorkboardNodeHandoff,
  WorkboardNodeVerification,
  WorkboardNodeVisualRead,
  WorkboardNodeWorktree,
  WorkboardReviewDecision,
  WorkboardReviewDecisionActor,
  WorkboardRoundReviewTimes,
  WorkboardVerificationVerdict,
  WorkboardVisualVerdict,
} from "@openclaw/workboard-contract";
import { definedFields } from "../record-fields.js";
import {
  currentNodeVerification,
  firstVerdictAt,
  reviewVerdictOf,
  type VerificationSlot,
  withVerdictSession,
} from "./review-readiness.js";

// A round adds about four rows; the cap bounds a card that never stops reworking.
const MAX_REVIEW_DECISIONS = 200;

type VerificationDecision = Extract<
  WorkboardReviewDecision,
  { kind: "verification" | "cross_verification" }
>;
type MoveDecision = Extract<WorkboardReviewDecision, { kind: "operator_decision" }>;
type VerdictDecision = Extract<WorkboardReviewDecision, { kind: "verdict" }>;
type DoneVerification = Extract<WorkboardNodeVerification, { phase: "done" }>;
type ImportedHandoff = Extract<WorkboardNodeHandoff, { phase: "imported" }>;
type CardDecisions = Pick<WorkboardCard, "reviewDecisions">;
/** What a decision is built from; the store's migration holds no more of a card. */
type DecisionCard = Pick<WorkboardCard, "metadata" | "reviewDecisions">;

type PublishedVerification = {
  verdict: WorkboardVerificationVerdict;
  model?: string;
  startedAt?: number;
  endedAt?: number;
  sessionKey?: string;
  notRun?: true;
  reportMissing?: true;
};

/**
 * One published review round, read from the card's review decisions: the
 * decision whose draft PR was pushed, with the verdict and verifications that
 * came before it. `verdict` is the newest `Verdict:` an agent posted on the
 * round before the decision, or `missed` when none came first; `verdictAt` is
 * when the first one arrived. Advisory (shadow acceptance) when the operator
 * decided; `decidedBy: "agent"` when an agent decided at rung b or c, with
 * `sampled` set for its accept. `delegated` marks an operator decision the
 * board's operator delegate made, after reading the verdict and verification
 * an operator decides blind. The operator reworked the round when the
 * ticket later reached rework round `round + 1`. `importedAt` and
 * `publishedAt` bound the round's wait for the decision; rounds recorded
 * before they existed lack them. `rung` is the rung the round ran at, so its
 * verification was visible to whoever decided it; absent = rung a.
 */
export type PublishedReviewRound = {
  round: number;
  verdict: "accept" | "rework" | "missed";
  importedAt?: number;
  publishedAt?: number;
  decidedBy?: "agent";
  sampled?: boolean;
  delegated?: true;
  readAt?: number;
  verdictAt?: number;
  verdictSessionKey?: string;
  /** The model that ran the newest verdict's session, when its turn's end was seen. */
  verdictModel?: string;
  crossVerification?: PublishedVerification;
  /** `visual` is set only when the operator recorded a visual check on the round. */
  verification?: PublishedVerification & {
    visual?: { verifier: WorkboardNodeVisualRead["verdict"]; operator: WorkboardVisualVerdict };
  };
  rung?: WorkboardAgentRung;
};

function publishedVerification(row: VerificationDecision | undefined) {
  return (
    row &&
    definedFields({
      verdict: row.outcome,
      model: row.model,
      startedAt: row.startedAt,
      endedAt: row.decidedAt,
      sessionKey: row.sessionKey,
      visual: row.visual,
      notRun: row.notRun,
      reportMissing: row.reportMissing,
    })
  );
}

/**
 * The card's published rounds, oldest first: one per published decision,
 * built from that round's rows since the publish before it. Accepted edge
 * case: a verdict or verification recorded after the decision is left out,
 * also when it arrived before the publish.
 */
export function publishedReviewRounds(card: CardDecisions | undefined): PublishedReviewRound[] {
  const rows = card?.reviewDecisions ?? [];
  const published: PublishedReviewRound[] = [];
  let from = 0;
  for (const [index, row] of rows.entries()) {
    if (row.kind !== "operator_decision" || !row.published) {
      continue;
    }
    const before = rows.slice(from, index).filter((entry) => entry.round === row.round);
    from = index + 1;
    const verdicts = before.filter((entry) => entry.kind === "verdict");
    const verification = (kind: VerificationDecision["kind"]) =>
      publishedVerification(
        before.findLast((entry): entry is VerificationDecision => entry.kind === kind),
      );
    published.push(
      definedFields<PublishedReviewRound>({
        round: row.round,
        verdict: verdicts.at(-1)?.outcome ?? "missed",
        importedAt: row.importedAt,
        publishedAt: row.publishedAt,
        decidedBy: row.actor === "operator" ? undefined : "agent",
        sampled: row.sampled,
        delegated: row.delegate === undefined ? undefined : true,
        readAt: row.readAt,
        verdictAt: verdicts[0]?.decidedAt,
        verdictSessionKey: verdicts.at(-1)?.sessionKey,
        verdictModel: verdicts.at(-1)?.model,
        crossVerification: verification("cross_verification"),
        verification: verification("verification"),
        rung: row.rung,
      }),
    );
  }
  return published;
}

type NewDecision<T extends WorkboardReviewDecision = WorkboardReviewDecision> = T extends unknown
  ? Omit<T, "id">
  : never;

function recorded(row: NewDecision): WorkboardReviewDecision {
  // SAFETY: a decision without its id, given one, is that decision.
  return definedFields({ id: randomUUID(), ...row }) as WorkboardReviewDecision;
}

function appended(card: CardDecisions, row: NewDecision): WorkboardReviewDecision[] {
  return [...(card.reviewDecisions ?? []), recorded(row)].slice(-MAX_REVIEW_DECISIONS);
}

/**
 * The rows of a published round as it was stored whole before the decision
 * table, the inverse of `publishedReviewRounds`. The record named no agent, so
 * the verdict's actor is read from its session and an agent's decision is
 * `agent:unknown`. It did not record the decision either: an agent's is its
 * verdict, and the operator's reads `rework` when the ticket reached the next
 * rework round (`reworkRound` is the ticket's latest).
 */
export function publishedRoundDecisions(
  entry: PublishedReviewRound,
  reworkRound: number,
): WorkboardReviewDecision[] {
  const { round } = entry;
  const byAgent = entry.decidedBy === "agent";
  const verification = (
    kind: VerificationDecision["kind"],
    record: PublishedReviewRound["verification"],
  ): NewDecision[] =>
    record
      ? [
          {
            kind,
            round,
            outcome: record.verdict,
            actor: sessionAgent(record.sessionKey),
            sessionKey: record.sessionKey,
            decidedAt: record.endedAt,
            model: record.model,
            startedAt: record.startedAt,
            visual: record.visual,
            notRun: record.notRun,
            reportMissing: record.reportMissing,
          },
        ]
      : [];
  const rows: NewDecision[] = [
    ...verification("verification", entry.verification),
    ...verification("cross_verification", entry.crossVerification),
    ...(entry.verdict === "missed"
      ? []
      : [
          {
            kind: "verdict" as const,
            round,
            outcome: entry.verdict,
            actor: entry.verdictSessionKey
              ? sessionAgent(entry.verdictSessionKey)
              : ("agent:unknown" as const),
            sessionKey: entry.verdictSessionKey,
            decidedAt: entry.verdictAt,
            model: entry.verdictModel,
          },
        ]),
    {
      kind: "operator_decision",
      round,
      outcome: (byAgent ? entry.verdict === "rework" : reworkRound > round) ? "rework" : "accept",
      actor: byAgent ? "agent:unknown" : "operator",
      decidedAt: entry.publishedAt,
      published: true,
      importedAt: entry.importedAt,
      publishedAt: entry.publishedAt,
      sampled: entry.sampled,
      readAt: entry.readAt,
      rung: entry.rung,
    },
  ];
  return rows.map(recorded);
}

/** The card's rows with the last one `matches` replaced; undefined when none matches. */
function withLastReplaced<T extends WorkboardReviewDecision>(
  card: CardDecisions,
  matches: (row: WorkboardReviewDecision) => row is T,
  replace: (row: T) => T,
): WorkboardReviewDecision[] | undefined {
  const rows = card.reviewDecisions ?? [];
  const index = rows.findLastIndex(matches);
  const row = rows[index];
  return row && matches(row) ? rows.with(index, replace(row)) : undefined;
}

function importedRound(
  card: DecisionCard,
): { worktree: WorkboardNodeWorktree; handoff: ImportedHandoff; round: number } | undefined {
  const worktree = card.metadata?.automation?.target?.worktree;
  const handoff = worktree?.handoff;
  return worktree && handoff?.phase === "imported"
    ? { worktree, handoff, round: worktree.rework?.round ?? 0 }
    : undefined;
}

/**
 * What an agent's verdict comment records, nothing for any other comment: its
 * row on the card's imported round and, on a round that waits in review, the
 * posting session on the handoff.
 */
export function verdictCommentPatch(
  card: WorkboardCard,
  comment: WorkboardComment,
  sessionKey: string | undefined,
): { automation?: WorkboardAutomation; reviewDecisions?: WorkboardReviewDecision[] } {
  return reviewVerdictOf(comment)
    ? {
        automation: sessionKey ? withVerdictSession(card, sessionKey) : undefined,
        reviewDecisions: withVerdictDecision(card, comment, sessionKey),
      }
    : {};
}

/** The card's rows with an agent's verdict comment on its imported round; undefined for any other comment. */
export function withVerdictDecision(
  card: DecisionCard,
  comment: WorkboardComment,
  sessionKey: string | undefined,
): WorkboardReviewDecision[] | undefined {
  const outcome = reviewVerdictOf(comment);
  const imported = importedRound(card);
  if (!outcome || !imported || !comment.source) {
    return undefined;
  }
  return appended(card, {
    kind: "verdict",
    round: imported.round,
    outcome,
    actor: comment.source,
    sessionKey,
    commentId: comment.id,
    decidedAt: comment.createdAt,
  });
}

/**
 * The card's rows with `model` on the session's newest verdict without one;
 * undefined when there is none.
 */
export function withVerdictModel(
  card: CardDecisions,
  sessionKey: string,
  model: string,
): WorkboardReviewDecision[] | undefined {
  return withLastReplaced(
    card,
    (row): row is VerdictDecision =>
      row.kind === "verdict" && row.sessionKey === sessionKey && row.model === undefined,
    (row) => ({ ...row, model }),
  );
}

/** The agent a session key names; a verification that never got a session is the verifier's. */
function sessionAgent(sessionKey: string | undefined): WorkboardReviewDecisionActor {
  return `agent:${sessionKey?.split(":")[1] ?? "verifier"}`;
}

/** The card's rows with a finished verification. */
export function withVerificationDecision(
  card: CardDecisions,
  slot: VerificationSlot,
  verification: DoneVerification,
): WorkboardReviewDecision[] {
  return appended(card, {
    kind: slot === "crossVerification" ? "cross_verification" : "verification",
    round: verification.round,
    outcome: verification.verdict,
    actor: sessionAgent(verification.sessionKey),
    sessionKey: verification.sessionKey,
    decidedAt: verification.endedAt,
    model: verification.model,
    startedAt: verification.startedAt,
    notRun: verification.notRun,
    reportMissing: verification.reportMissing,
  });
}

/** The card's rows with the operator's visual check beside the verifier's read on the round's verification. */
export function withVisualCheckDecision(
  card: CardDecisions,
  verification: DoneVerification,
  operator: WorkboardVisualVerdict,
): WorkboardReviewDecision[] | undefined {
  const verifier = verification.visual?.verdict;
  return verifier === undefined
    ? undefined
    : withLastReplaced(
        card,
        (row): row is VerificationDecision =>
          row.kind === "verification" && row.round === verification.round,
        (row) => ({ ...row, visual: { verifier, operator } }),
      );
}

function moveDecision(
  worktree: WorkboardNodeWorktree,
  handoff: ImportedHandoff,
  rework: boolean,
  decidedAt: number,
  commentId?: string,
): NewDecision<MoveDecision> {
  return {
    kind: "operator_decision",
    round: worktree.rework?.round ?? 0,
    // An agent decides by moving to done; without `sampled` that move is its rework verdict.
    outcome:
      rework || (handoff.decidedBy !== undefined && handoff.sampled === undefined)
        ? "rework"
        : "accept",
    actor: handoff.decidedBy ?? "operator",
    commentId,
    decidedAt,
    published: false,
    importedAt: handoff.importedAt,
    sampled: handoff.sampled,
    rung: worktree.rung,
    delegate: handoff.delegatedTo,
  };
}

function reworkDecided(card: WorkboardCard): boolean {
  return card.status === "todo" || card.status === "ready";
}

/**
 * The card's rows with the decision its move made on its imported round,
 * `card` being the card as moved. A repeat of the round's pending decision,
 * such as the retry after a failed publish, replaces it at the end, so a
 * verdict posted in between counts for the round. `commentId` is the notice
 * of a delegated decision, or the note on an agent's accept whose base merge
 * check was degraded.
 */
export function withMoveDecision(
  card: WorkboardCard,
  now: number,
  commentId?: string,
): WorkboardReviewDecision[] {
  const imported = importedRound(card);
  if (!imported) {
    return card.reviewDecisions ?? [];
  }
  const decision = moveDecision(
    imported.worktree,
    imported.handoff,
    reworkDecided(card),
    now,
    commentId,
  );
  const rows = (card.reviewDecisions ?? []).filter(
    (row) =>
      row.kind !== "operator_decision" ||
      row.published ||
      row.round !== decision.round ||
      row.outcome !== decision.outcome ||
      row.actor !== decision.actor,
  );
  return appended({ reviewDecisions: rows }, decision);
}

/**
 * The card's rows without its imported round's verifications: the operator
 * re-runs them, and a dropped run is not the round's result.
 */
export function withoutVerificationDecisions(card: WorkboardCard): WorkboardReviewDecision[] {
  const round = importedRound(card)?.round;
  return (card.reviewDecisions ?? []).filter(
    (row) => row.kind === "verdict" || row.kind === "operator_decision" || row.round !== round,
  );
}

/**
 * The card's rows with its imported round's decision published. Every publish
 * leaves a published decision, so the card's last published round is always
 * the one its published handoff names: a round decided before decisions were
 * recorded has no pending row and gets its decision here.
 */
export function withPublishedDecision(
  card: WorkboardCard,
  publishedAt: number,
): WorkboardReviewDecision[] | undefined {
  const imported = importedRound(card);
  if (!imported) {
    return undefined;
  }
  const published = { published: true, publishedAt };
  return (
    withLastReplaced(
      card,
      (row): row is MoveDecision =>
        row.kind === "operator_decision" && !row.published && row.round === imported.round,
      (row) => ({ ...row, ...published }),
    ) ??
    appended(card, {
      ...moveDecision(imported.worktree, imported.handoff, reworkDecided(card), publishedAt),
      ...published,
    })
  );
}

/** The card's rows with its latest published round marked read by the operator. */
export function withSampleReadDecision(
  card: CardDecisions,
  readAt: number,
): WorkboardReviewDecision[] | undefined {
  return withLastReplaced(
    card,
    (row): row is MoveDecision => row.kind === "operator_decision" && row.published,
    (row) => ({ ...row, readAt }),
  );
}

/**
 * Each round's verification span and verdict time, oldest first: published
 * rounds from the card's review decisions, the imported round from the live
 * record. A round published before the times were recorded falls back to the
 * comments for its verdict and has no verification span.
 */
export function nodeRoundReviewTimes(
  card: WorkboardCard,
  worktree: WorkboardNodeWorktree,
): WorkboardRoundReviewTimes[] {
  const published = publishedReviewRounds(card).flatMap((entry): WorkboardRoundReviewTimes[] => {
    if (entry.importedAt === undefined) {
      return [];
    }
    const { startedAt, endedAt } = entry.verification ?? {};
    const verdictAt = entry.verdictAt ?? firstVerdictAt(card, entry.importedAt, entry.publishedAt);
    return [
      {
        round: entry.round,
        importedAt: entry.importedAt,
        ...(startedAt === undefined
          ? {}
          : { verification: { startedAt, ...(endedAt === undefined ? {} : { endedAt }) } }),
        ...(verdictAt === undefined ? {} : { verdictAt }),
      },
    ];
  });
  const handoff = worktree.handoff;
  if (handoff?.phase !== "imported") {
    return published;
  }
  const verification = currentNodeVerification(worktree, handoff);
  const verdictAt = firstVerdictAt(card, handoff.importedAt);
  return [
    ...published,
    {
      round: worktree.rework?.round ?? 0,
      importedAt: handoff.importedAt,
      ...(verification
        ? {
            verification: {
              startedAt: verification.startedAt,
              ...(verification.phase === "done" ? { endedAt: verification.endedAt } : {}),
            },
          }
        : {}),
      ...(verdictAt === undefined ? {} : { verdictAt }),
    },
  ];
}

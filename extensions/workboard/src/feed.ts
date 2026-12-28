import {
  workboardAgentDecides,
  type WorkboardCard,
  type WorkboardComment,
  type WorkboardCommentSource,
  type WorkboardNodeChanges,
  type WorkboardNodeHandoff,
  type WorkboardNodeVerification,
  type WorkboardOperatorCard,
  type WorkboardOrchestrationSettings,
  type WorkboardPullRequestState,
  type WorkboardStatus,
  type WorkboardVerificationVerdict,
} from "@openclaw/workboard-contract";
import { definedFields } from "../record-fields.js";
import { type PublishedReviewRound, publishedReviewRounds } from "./review-decisions.js";

/** One agent's finished verification as the feed last posted it. */
type FeedVerdict = {
  endedAt: number;
  verdict: WorkboardVerificationVerdict;
  summary: string;
};

/**
 * The card facts the board feed posts about, as it last posted them, so the
 * next pass posts only what changed. `commentsThrough` is the `createdAt` of
 * the newest comment it posted.
 */
export type WorkboardFeedFacts = {
  status: WorkboardStatus;
  archived?: true;
  needsUser?: true;
  nodeId?: string;
  handoff?: WorkboardNodeHandoff["phase"];
  pullRequest?: {
    url: string;
    state?: WorkboardPullRequestState;
    autoMerged?: true;
    heldPaths?: string[];
    /** The head a held-path or billing hold was read at; the hold post's buttons name it. */
    heldAt?: string;
  };
  verification?: FeedVerdict;
  crossVerification?: FeedVerdict;
  review?: { count: number; round: number; verdict: PublishedReviewRound["verdict"] };
  reworkRound?: number;
  /** A rung-a round ready for the operator's decision, named by its imported head. */
  decision?: FeedDecision;
  commentsThrough: number;
};

type FeedDecision = {
  round: number;
  headCommit: string;
  changes?: WorkboardNodeChanges["totals"];
  previewUrl?: string;
};

/**
 * A card's thread in its board's feed and what was last posted there.
 * `claimedCommentIds` are operator comments taken from replies in the
 * thread, which the feed does not post back.
 */
export type WorkboardCardFeed = {
  threadId?: string;
  seen: WorkboardFeedFacts;
  claimedCommentIds?: string[];
  /**
   * Posted comments the operator view still hid (a verdict or verification
   * of an undecided round); each is posted again once the decision shows it.
   */
  hiddenCommentIds?: string[];
  /** When opening the thread last failed; it is tried again after a while. */
  openFailedAt?: number;
  /** The feed's agent has a session for this card, deleted when the card is archived. */
  answerSession?: true;
  /**
   * The channel archived the thread once the card was done or archived; a post
   * reopens it. Rows from before this field carry `closed`, set even when the
   * channel could not archive, which the next write drops.
   */
  threadArchived?: true;
  /** When archiving the thread last failed; it is tried again after a while. */
  archiveFailedAt?: number;
};

const NEEDS_USER_LABEL = "needs:user";
const SUMMARY_CHARS = 200;
const COMMENT_CHARS = 300;

type FeedEventFields = {
  opened: { status: WorkboardStatus };
  started: { nodeId?: string };
  handoff: unknown;
  verdict: {
    check: "verification" | "crossVerification";
    verdict: WorkboardVerificationVerdict;
    summary: string;
  };
  review: { round: number; verdict: PublishedReviewRound["verdict"] };
  pr_opened: { url: string };
  /** Held for a held path (`paths`) or for checks GitHub refused for billing. */
  pr_held: { paths?: string[]; headCommit: string };
  pr_merged: { url: string; auto: boolean };
  rework: { round: number };
  decide: FeedDecision;
  needs_user: unknown;
  blocked: unknown;
  done: unknown;
  archived: unknown;
  comment: { commentId: string; source?: WorkboardCommentSource; body: string };
};

type FeedEventKind = keyof FeedEventFields;
type FeedEventOf<K extends FeedEventKind> = { kind: K } & FeedEventFields[K];

/** One step of a card the board feed posts, in the order the diff found it. */
export type FeedEvent = { [K in FeedEventKind]: FeedEventOf<K> }[FeedEventKind];

export type FeedPersona =
  | { kind: "agent"; agentId: string }
  | { kind: "workboard" }
  | { kind: "operator" };

/** A button under a post; `value` is the callback data the press hands back. */
export type FeedButton = { label: string; value: string; style: "success" | "secondary" };

export type FeedPost = {
  text: string;
  persona: FeedPersona;
  mentionOperator: boolean;
  buttons?: FeedButton[];
};

/** What a template needs beyond its event: the card and the board's verifiers. */
export type FeedRenderContext = {
  cardId: string;
  ref: string;
  /** The card's title without its `[KEY]` tag. */
  title?: string;
  /** Where the operator opens the card in the Control UI. */
  cardUrl?: string;
  agentId?: string;
  orchestration?: Pick<WorkboardOrchestrationSettings, "verifier" | "crossVerifier">;
};

/**
 * The interactive namespace of the feed's buttons. It keeps the name of its
 * first use, the hold post, so buttons already posted still reach the feed.
 */
export const FEED_BUTTON_NAMESPACE = "workboard-held";

/** Hold post: approve or keep holding the merge. Decision post: accept or rework the round. */
type FeedButtonAction = "approve" | "hold" | "accept" | "rework";
const FEED_BUTTON_ACTIONS: ReadonlySet<string> = new Set(["approve", "hold", "accept", "rework"]);

/**
 * A button's callback data: the card and the head the post was read at, so a
 * press on an older post is refused. It names what was pressed, never who may
 * press it.
 */
function feedButtonCallback(action: FeedButtonAction, cardId: string, headCommit: string): string {
  return `${FEED_BUTTON_NAMESPACE}:${action}:${cardId}:${headCommit}`;
}

export type FeedButtonPress = { action: FeedButtonAction; cardId: string; headCommit: string };

/** Reads a press's payload, the callback data after the namespace. */
export function parseFeedButtonPayload(payload: string): FeedButtonPress | undefined {
  const [action, cardId, headCommit, ...rest] = payload.split(":");
  return action && FEED_BUTTON_ACTIONS.has(action) && cardId && headCommit && !rest.length
    ? { action: action as FeedButtonAction, cardId, headCommit }
    : undefined;
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function feedVerdict(record: WorkboardNodeVerification | undefined) {
  return record?.phase === "done"
    ? {
        endedAt: record.endedAt,
        verdict: record.verdict,
        summary: oneLine(record.summary, SUMMARY_CHARS),
      }
    : undefined;
}

/**
 * The round the operator decides now: imported, at rung a, and past the wait
 * for its verification and verdict (`stage` from the operator view).
 */
function feedDecision(card: WorkboardOperatorCard): FeedDecision | undefined {
  const worktree = card.metadata?.automation?.target?.worktree;
  const handoff = worktree?.handoff;
  const stage = card.stage?.kind;
  if (
    handoff?.phase !== "imported" ||
    workboardAgentDecides(worktree?.rung) ||
    (stage !== "awaiting_review" && stage !== "review_incomplete")
  ) {
    return undefined;
  }
  const round = worktree?.rework?.round ?? 0;
  const preview = card.preview;
  return definedFields<FeedDecision>({
    round,
    headCommit: handoff.headCommit,
    changes: card.rounds?.find((entry) => entry.round === round)?.changes?.totals,
    previewUrl:
      preview?.state === "up" && preview.headCommit === handoff.headCommit
        ? preview.url
        : undefined,
  });
}

/** The card's feed facts, read from the operator view so hidden results stay hidden. */
export function collectFeedFacts(card: WorkboardOperatorCard): WorkboardFeedFacts {
  const target = card.metadata?.automation?.target;
  const worktree = target?.worktree;
  const handoff = worktree?.handoff;
  const published = handoff?.phase === "published" ? handoff : undefined;
  const wait = published?.pullRequest?.autoMergeWait;
  const reviews = publishedReviewRounds(card);
  const review = reviews.at(-1);
  const newestComment = Math.max(0, ...(card.metadata?.comments ?? []).map((c) => c.createdAt));
  return definedFields<WorkboardFeedFacts>({
    status: card.status,
    archived: card.metadata?.archivedAt ? true : undefined,
    needsUser: card.labels.includes(NEEDS_USER_LABEL) ? true : undefined,
    nodeId: target?.nodeId,
    handoff: handoff?.phase,
    pullRequest: published
      ? definedFields({
          url: published.pullRequestUrl,
          state: published.pullRequest?.state,
          autoMerged: published.pullRequest?.autoMerged,
          heldPaths: wait?.reason === "held_path" ? wait.paths : undefined,
          heldAt:
            wait?.reason === "held_path" || wait?.reason === "checks_billing"
              ? wait.headCommit
              : undefined,
        })
      : undefined,
    verification: feedVerdict(worktree?.verification),
    crossVerification: feedVerdict(worktree?.crossVerification),
    review: review
      ? { count: reviews.length, round: review.round, verdict: review.verdict }
      : undefined,
    reworkRound: worktree?.rework?.round,
    decision: feedDecision(card),
    commentsThrough: newestComment,
  });
}

function newVerdict(prev: FeedVerdict | undefined, next: FeedVerdict | undefined) {
  return next && next.endedAt !== prev?.endedAt ? next : undefined;
}

/**
 * The steps between what the feed last posted and the card now. Fields that
 * only went away (a label removed, a verification dropped for a rerun) post
 * nothing; the feed reports progress, not every edit.
 */
export function diffFeedFacts(prev: WorkboardFeedFacts, next: WorkboardFeedFacts): FeedEvent[] {
  const events: FeedEvent[] = [];
  const entered = (status: WorkboardStatus) => next.status === status && prev.status !== status;
  if (entered("running")) {
    events.push(definedFields({ kind: "started" as const, nodeId: next.nodeId }));
  }
  if (next.handoff === "imported" && prev.handoff !== "imported") {
    events.push({ kind: "handoff" });
  }
  for (const check of ["verification", "crossVerification"] as const) {
    const verdict = newVerdict(prev[check], next[check]);
    if (verdict) {
      events.push({ kind: "verdict", check, verdict: verdict.verdict, summary: verdict.summary });
    }
  }
  if (next.review && next.review.count > (prev.review?.count ?? 0)) {
    events.push({ kind: "review", round: next.review.round, verdict: next.review.verdict });
  }
  const pr = next.pullRequest;
  if (pr && pr.url !== prev.pullRequest?.url) {
    events.push({ kind: "pr_opened", url: pr.url });
  }
  // A hold at a new head is a new hold: the buttons of the old post name the old head.
  if (pr?.heldAt && pr.heldAt !== prev.pullRequest?.heldAt) {
    events.push({
      kind: "pr_held",
      headCommit: pr.heldAt,
      ...(pr.heldPaths ? { paths: pr.heldPaths } : {}),
    });
  }
  if (pr?.state === "merged" && prev.pullRequest?.state !== "merged") {
    events.push({ kind: "pr_merged", url: pr.url, auto: pr.autoMerged === true });
  }
  if ((next.reworkRound ?? 0) > (prev.reworkRound ?? 0)) {
    events.push({ kind: "rework", round: next.reworkRound ?? 0 });
  }
  // A preview coming up later does not post the decision again.
  if (next.decision && next.decision.headCommit !== prev.decision?.headCommit) {
    events.push({ kind: "decide", ...next.decision });
  }
  if (next.needsUser && !prev.needsUser) {
    events.push({ kind: "needs_user" });
  }
  if (entered("blocked")) {
    events.push({ kind: "blocked" });
  }
  if (entered("done")) {
    events.push({ kind: "done" });
  }
  if (next.archived && !prev.archived) {
    events.push({ kind: "archived" });
  }
  return events;
}

/**
 * The comments to post, oldest first, as `view` (the card as the operator
 * sees it) shows them: those newer than the feed's last post except the ones
 * the feed took from thread replies, and those it posted hidden that the
 * operator's decision has shown since. `hiddenCommentIds` are the posted
 * comments `view` still hides.
 */
export function feedCommentEvents(
  card: WorkboardCard,
  view: WorkboardCard,
  feed: WorkboardCardFeed,
): { events: FeedEvent[]; hiddenCommentIds: string[] } {
  const bodies = new Map((card.metadata?.comments ?? []).map((c) => [c.id, c.body]));
  const claimed = new Set(feed.claimedCommentIds);
  const wasHidden = new Set(feed.hiddenCommentIds);
  const comments = view.metadata?.comments ?? [];
  const isNew = (c: WorkboardComment) =>
    c.createdAt > feed.seen.commentsThrough && !claimed.has(c.id);
  const isHidden = (c: WorkboardComment) => bodies.get(c.id) !== c.body;
  const events = comments
    .filter((c) => isNew(c) || (wasHidden.has(c.id) && !isHidden(c)))
    .toSorted((a, b) => a.createdAt - b.createdAt)
    .map((comment) =>
      definedFields({
        kind: "comment" as const,
        commentId: comment.id,
        source: comment.source,
        body: oneLine(comment.body, COMMENT_CHARS),
      }),
    );
  const hiddenCommentIds = comments
    .filter((c) => isHidden(c) && (isNew(c) || wasHidden.has(c.id)))
    .map((c) => c.id);
  return { events, hiddenCommentIds };
}

// Webhook posts ping whatever they name, so text the feed did not write
// cannot mention anyone; the feed adds the operator's mention itself.
function quiet(text: string): string {
  return text.replace(/@(everyone|here)/gu, "@​$1").replace(/<([@#&!])/gu, "<​$1");
}

function agent(agentId: string | undefined): FeedPersona {
  return agentId ? { kind: "agent", agentId } : { kind: "workboard" };
}

const WORKBOARD: FeedPersona = { kind: "workboard" };

type Templates = {
  [K in FeedEventKind]: (event: FeedEventOf<K>, ctx: FeedRenderContext) => FeedPost;
};

function post(persona: FeedPersona, text: string, mentionOperator = false): FeedPost {
  return { persona, text, mentionOperator };
}

const TEMPLATES: Templates = {
  opened: (e, ctx) => {
    const ref = ctx.cardUrl ? `[${ctx.ref}](<${ctx.cardUrl}>)` : ctx.ref;
    const title = ctx.title ? ` ${quiet(oneLine(ctx.title, 200))}` : "";
    const agentNote = ctx.agentId ? `, with @${ctx.agentId}` : "";
    return post(WORKBOARD, `${ref}${title}: ${e.status}${agentNote}.`);
  },
  started: (e, ctx) =>
    post(agent(ctx.agentId), `Started ${ctx.ref}${e.nodeId ? ` on ${quiet(e.nodeId)}` : ""}.`),
  handoff: (_e, ctx) => {
    const verifier = ctx.orchestration?.verifier?.agentId;
    return post(
      agent(ctx.agentId),
      verifier
        ? `@${verifier} ${ctx.ref} is yours: the round is ready to verify.`
        : `${ctx.ref}: the round is ready for review.`,
    );
  },
  verdict: (e, ctx) => {
    const by = ctx.orchestration?.[e.check === "verification" ? "verifier" : "crossVerifier"];
    const crossVerifier = ctx.orchestration?.crossVerifier?.agentId;
    const next =
      e.verdict !== "pass"
        ? `back to @${ctx.agentId ?? "dev"}`
        : e.check === "verification" && crossVerifier
          ? `@${crossVerifier}`
          : "review";
    return post(agent(by?.agentId), `${e.verdict}: ${quiet(e.summary)} -> ${next}`);
  },
  review: (e) => post(WORKBOARD, `Round ${e.round} review: ${e.verdict}.`),
  pr_opened: (e) => post(WORKBOARD, `PR opened: ${quiet(e.url)}`),
  pr_held: (e, ctx) => ({
    ...post(
      WORKBOARD,
      e.paths
        ? `The PR waits for the operator's merge: it touches ${quiet(e.paths.join(", "))}`
        : "The PR waits for the operator's merge: GitHub refused to run checks because the Actions budget is spent, so nothing tested it.",
    ),
    buttons: [
      {
        label: "Approve merge",
        value: feedButtonCallback("approve", ctx.cardId, e.headCommit),
        style: "success",
      },
      {
        label: "Keep holding",
        value: feedButtonCallback("hold", ctx.cardId, e.headCommit),
        style: "secondary",
      },
    ],
  }),
  pr_merged: (e) => post(WORKBOARD, `PR merged${e.auto ? " by Workboard" : ""}: ${quiet(e.url)}`),
  rework: (e, ctx) => post(WORKBOARD, `Rework round ${e.round} -> @${ctx.agentId ?? "dev"}`),
  decide: (e, ctx) => ({
    ...post(
      WORKBOARD,
      [
        `${ctx.ref}${e.round ? ` rework round ${e.round}` : ""} waits for your decision.`,
        ...(e.changes
          ? [`Changed: ${e.changes.files} files, +${e.changes.added} -${e.changes.deleted}.`]
          : []),
        ...(e.previewUrl ? [`Preview: ${quiet(e.previewUrl)}`] : []),
        "Dev's verdict and the verification stay hidden until you decide. Accept publishes the draft PR. Rework publishes it too and sends the round back with the review findings.",
      ].join("\n"),
      true,
    ),
    buttons: [
      {
        label: "Accept",
        value: feedButtonCallback("accept", ctx.cardId, e.headCommit),
        style: "success",
      },
      {
        label: "Rework",
        value: feedButtonCallback("rework", ctx.cardId, e.headCommit),
        style: "secondary",
      },
    ],
  }),
  needs_user: (_e, ctx) => post(WORKBOARD, `${ctx.ref} needs you.`, true),
  blocked: (_e, ctx) => post(WORKBOARD, `${ctx.ref} is blocked.`, true),
  done: (_e, ctx) => post(WORKBOARD, `${ctx.ref} is done.`),
  archived: (_e, ctx) => post(WORKBOARD, `${ctx.ref} was archived.`),
  comment: (e) =>
    post(
      e.source === "operator"
        ? { kind: "operator" }
        : agent(e.source?.slice("agent:".length) || undefined),
      quiet(e.body),
    ),
};

export function renderFeedEvent<K extends FeedEventKind>(
  event: FeedEventOf<K>,
  ctx: FeedRenderContext,
): FeedPost {
  return TEMPLATES[event.kind](event, ctx);
}

const TITLE_KEY = /^\[([^\]\s]{1,32})\]/u;

/** The card's own key from a `[KEY] title`, else a short id. */
export function feedCardRef(card: Pick<WorkboardCard, "id" | "title">): string {
  const key = TITLE_KEY.exec(card.title)?.[1];
  return key ? quiet(key) : card.id.slice(0, 8);
}

/** The card's title as the feed shows it beside its ref. */
export function feedCardTitle(card: Pick<WorkboardCard, "title">): string {
  return card.title.replace(TITLE_KEY, "").trim();
}

/** The card opened on its board in the Control UI at `controlUiUrl`. */
export function feedCardUrl(controlUiUrl: string, boardId: string, cardId: string): string {
  return `${controlUiUrl}/workboard/${encodeURIComponent(boardId)}?p.cardId=${encodeURIComponent(cardId)}`;
}

/** Discord caps thread names at 100 characters. */
export function feedThreadName(card: Pick<WorkboardCard, "id" | "title">): string {
  const name = TITLE_KEY.test(card.title) ? card.title : `[${feedCardRef(card)}] ${card.title}`;
  return oneLine(name, 100);
}

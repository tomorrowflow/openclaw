import type { WorkboardCard } from "@openclaw/workboard-contract";
import { cardTitleKey } from "./card-lookup.js";
import {
  markPullRequestRework,
  readReworkPullRequest,
  unmarkPullRequestRework,
  type WorkboardGitHubAccess,
} from "./node-ticket-publish.js";
import type { NodeTicketStartWait } from "./node-ticket-start-queue.js";
import {
  hostGit,
  nodeTicketReopen,
  nodeTicketReopenSubject,
  nodeTicketReviewComments,
  nodeTicketTarget,
} from "./node-ticket.js";
import {
  type WorkboardNodeTicketSlot,
  type WorkboardSlotFull,
  workboardRoutePinnedNode,
} from "./store-constants.js";
import type { WorkboardStore } from "./store.js";

/**
 * Starts one card through the dispatcher's exact start path. `request`
 * queues it while its parents are not done or its slot is full; `drain`
 * starts it only while it is queued; `probe` reports what a queued card still
 * waits for without starting it.
 */
export type WorkboardNodeTicketStart = (
  cardId: string,
  queue: "request" | "drain" | "probe",
) => Promise<{
  startFailures: ReadonlyArray<{ error: string; changed?: true }>;
  queued?: WorkboardCard;
  queuedForSlot?: WorkboardSlotFull;
  wait?: NodeTicketStartWait;
}>;

/**
 * D56: a published ticket moved back to todo starts its rework round once it
 * carries a review comment, queues while the node-ticket pool is full, and
 * goes back to backlog with the next step when no review comment says what
 * should change. A ticket waiting with questions resumes the same way once a
 * comment answers them, and goes back to review without one.
 *
 * A rework round first reads its open PR on GitHub once. A PR that conflicts
 * with its base is review enough: the round merges the base. A round opened
 * only for a conflict that has cleared since does not run while the PR head is
 * still the published one: an accepted publish goes back to done, any other
 * to backlog. On a head someone pushed, it re-runs the proof. A reopen that
 * queued runs again, with `queue: "drain"`, once nothing holds its start.
 */
export async function reopenNodeTicket(params: {
  store: WorkboardStore;
  github: WorkboardGitHubAccess;
  start: WorkboardNodeTicketStart;
  card: WorkboardCard;
  now: () => number;
  /** The card is queued and nothing holds its start: start it through the queue drain. */
  queue?: "drain";
}): Promise<WorkboardSlotFull | undefined> {
  const { store, card } = params;
  const reopen = nodeTicketReopen(card, params.now());
  if (!reopen) {
    return undefined;
  }
  const { worktreePath, round } = reopen;
  const rework = reopen.kind === "rework";
  const target = nodeTicketTarget(card);
  const worktree = target?.worktree;
  const published =
    rework && worktree?.handoff?.phase === "published" ? worktree.handoff : undefined;
  const pull = published ? await readReworkPullRequest(params.github, card) : undefined;
  const live = pull && !("error" in pull) ? pull : undefined;
  // Workboard's own comments, the conflict notice among them, carry no source.
  const noFeedback = (current: WorkboardCard) =>
    nodeTicketReviewComments(current).every((comment) => comment.source === undefined);
  const conflictCleared =
    published?.conflictReworkAt !== undefined &&
    live?.conflicts === false &&
    live.head !== undefined &&
    noFeedback(card);
  const stale = conflictCleared && live.head === published.headCommit;
  if (stale && published.conflictReworkFromDone) {
    const unmarked = await unmarkPullRequestRework(params.github, live);
    await store.addNodeTicketNotice(card.id, {
      worktreePath,
      status: "done",
      endsConflictRound: true,
      body: [
        `${live.url} merges into its base branch again at the accepted head ${published.headCommit.slice(0, 12)}, so rework round ${round}, opened only for that conflict, does not run.`,
        unmarked,
      ]
        .filter(Boolean)
        .join(" "),
      applies: (current) =>
        nodeTicketReopen(current, params.now())?.kind === "rework" && noFeedback(current),
    });
    return undefined;
  }
  if (conflictCleared && !stale && live.head) {
    const head = live.head.slice(0, 12);
    const body = `Since the conflict notice, ${live.url} moved from the ${published.conflictReworkFromDone ? "accepted" : "published"} ${published.headCommit.slice(0, 12)} to ${head}, which merges into its base branch. Do not merge the base branch; re-run the ticket's proof on ${head} and report it, since no review verified that head.`;
    if (!nodeTicketReviewComments(card).some((comment) => comment.body === body)) {
      await store.addComment(card.id, { body });
    }
  }
  const reviewed =
    !stale &&
    (reopen.reviewed ||
      (published !== undefined &&
        live?.conflicts === true &&
        (await store.reopenConflictingPullRequest(card.id, {
          worktreePath,
          pullRequestUrl: published.pullRequestUrl,
          now: params.now(),
        })) !== undefined));
  // A notice moves reviewFrom past the review comments, so a marking failure
  // rides on the backlog notice or is a plain comment after the start, once per round.
  const unmarked = await markPullRequestRework({ github: params.github, pull, round });
  const noteUnmarked = async () => {
    if (unmarked && !nodeTicketReviewComments(card).some((comment) => comment.body === unmarked)) {
      await store.addComment(card.id, { body: unmarked });
    }
  };
  if (!reviewed) {
    await store.addNodeTicketNotice(card.id, {
      worktreePath,
      status: rework ? "backlog" : "review",
      ...(stale ? { endsConflictRound: true as const } : {}),
      body: rework
        ? [
            `Reopened without a review comment; add what should change and move it to todo again to start rework round ${round}.`,
            unmarked,
          ]
            .filter(Boolean)
            .join("\n\n")
        : reopen.kind === "grill"
          ? "Moved to todo while grilling; the grilling goes on in its grill session, which the card names once it is open. Finish it there, or choose End grilling on the card to let the agent continue with the grill session's last reply, if it has one."
          : "Moved to todo without an answer; answer the questions in a comment and move it to todo again to resume the session.",
      // The conflict notice still counts as review until this notice passes it.
      applies: (current) => {
        const still = nodeTicketReopen(current, params.now());
        return stale ? still?.kind === "rework" && noFeedback(current) : still?.reviewed === false;
      },
    });
    return undefined;
  }
  const key = cardTitleKey(card.title);
  if (published && target && worktree && key) {
    const log = await hostGit(target.hostRepoPath, [
      "log",
      "--format=%B",
      `${worktree.baseCommit}..${published.headCommit}`,
    ]);
    const named = new RegExp(`(?<![\\w.-])${key.replaceAll(".", "\\.")}(?![\\w-]|\\.\\d)`, "i");
    const body = `No commit on ${worktree.branch} names the ticket ID ${key}. Add a new commit whose message names it, such as \`git commit --allow-empty -m "${key}: <what the ticket changes>"\`; never amend or rebase its published commits.`;
    if (
      log.code === 0 &&
      !named.test(log.stdout) &&
      !nodeTicketReviewComments(card).some((comment) => comment.body === body)
    ) {
      await store.addComment(card.id, { body });
    }
  }
  if (params.queue) {
    const full = await drainStartQueue({ store, start: params.start, card });
    await noteUnmarked();
    return full;
  }
  const { startFailures, queued } = await params.start(card.id, "request");
  await noteUnmarked();
  const failure = startFailures[0];
  // A start that claimed the card already blocked it on failure or queued it
  // again for when its node is back; only a refusal before the claim leaves
  // the reopened card in todo.
  const current = failure && !queued ? await store.get(card.id) : undefined;
  if (
    !failure ||
    !current ||
    current.startRequest?.requestedAt !== card.startRequest?.requestedAt ||
    !nodeTicketReopen(current, params.now())?.reviewed
  ) {
    return undefined;
  }
  const what = nodeTicketReopenSubject(reopen);
  await store.block(
    card.id,
    {
      reason: `${what} could not start: ${failure.error}\nFix the cause, then move the card to todo again.`,
    },
    null,
  );
  return undefined;
}

export const POOL_SLOT = "pool";

/**
 * Which slot a queued card waits on: its route, and the node its worktree
 * pins it to, or the shared pool when no route matches.
 */
export function slotKey(slot: WorkboardNodeTicketSlot | undefined): string {
  const route = slot?.route;
  return route
    ? `${route.boardId}#${route.index}@${workboardRoutePinnedNode(route) ?? "*"}`
    : POOL_SLOT;
}

/**
 * Starts one queued node ticket. A card that still waits on its parents or a
 * full slot, or that changed while the start read it, stays queued for the
 * next card change; any other refusal blocks it with the reason. Returns
 * why a slot holds the card, so the pass skips later cards on that slot.
 */
export async function drainStartQueue(params: {
  store: WorkboardStore;
  start: WorkboardNodeTicketStart;
  card: WorkboardCard;
}): Promise<WorkboardSlotFull | undefined> {
  const { startFailures, queued, queuedForSlot } = await params.start(params.card.id, "drain");
  const failure = startFailures[0];
  if (!failure || queued || failure.changed) {
    return queuedForSlot;
  }
  // A start that claimed the card already blocked it on failure, or queued it again.
  const current = await params.store.get(params.card.id);
  if (current?.startRequest?.requestedAt !== params.card.startRequest?.requestedAt) {
    return undefined;
  }
  await params.store.block(
    params.card.id,
    {
      reason: `The queued start failed: ${failure.error}\nFix the cause, then start the card again.`,
    },
    null,
  );
  return undefined;
}

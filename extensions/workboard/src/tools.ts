import {
  WORKBOARD_CARD_KINDS,
  WORKBOARD_STATUSES,
  WORKBOARD_VERIFICATION_OUTCOMES,
  type WorkboardCard,
} from "@openclaw/workboard-contract";
import {
  jsonResult,
  readNumberParam,
  readStringArrayParam,
  readStringParam,
} from "openclaw/plugin-sdk/core";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Type } from "typebox";
import { redactCard } from "./card-redaction.js";
import { answersOperatorInThread } from "./feed-answer.js";
import type { WorkboardHealthReader } from "./health.js";
import { relatedCardIds } from "./node-ticket-artifacts.js";
import { readNodeTicketChangeDiff } from "./node-ticket-changes.js";
import { stopNodeTicket, type NodeTicketStopGateway } from "./node-ticket-stop.js";
import { nodeTicketReviewComments, nodeTicketTarget } from "./node-ticket.js";
import { cardBoardId } from "./store-card-helpers.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import { normalizeCommentSource } from "./store-value-normalizers.js";
import type { WorkboardStore } from "./store.js";
import {
  cardIdField,
  cardIdParams,
  claimTokenField,
  createWorkboardCardMutations,
  resolveCardIdParams,
  strictObject,
  workspaceField,
} from "./tools-card-mutations.js";
import { agentReadPayload, operatorCommentUnanswered, summarizeCard } from "./tools-card-views.js";
import { createWorkboardOrchestrationTools } from "./tools-orchestration.js";

const AGENT_DIFF_CHARS = 30_000;

function contextOwner(ctx: OpenClawPluginToolContext | undefined): string {
  return ctx?.agentId || ctx?.sessionKey || ctx?.sessionId || "agent";
}

function redactedProofResult(card: WorkboardCard) {
  const proofId = card.metadata?.proof?.at(-1)?.id;
  if (!proofId) {
    throw new Error("proof was not retained in card metadata.");
  }
  return jsonResult({
    card: redactCard(card),
    proofId,
  });
}

/** Whether the agent is the card's board operator delegate, which may comment on a card another agent claimed but gets no moves there. */
async function commentsForOperator(
  store: WorkboardStore,
  context: OpenClawPluginToolContext | undefined,
  card: WorkboardCard,
): Promise<boolean> {
  const agentId = context?.agentId;
  if (!agentId) {
    return false;
  }
  const board = (await store.listBoards()).boards.find((entry) => entry.id === cardBoardId(card));
  return board?.orchestration?.operatorDelegate?.agentId === agentId;
}

const ScopedClaimTokenField = claimTokenField("Claim token for claimed cards.");

const CardIdOnlySchema = strictObject({ id: cardIdField() });

const CardIdSchema = strictObject({
  id: cardIdField(),
  token: claimTokenField(),
});

const toolSchemas = {
  list: strictObject({
    status: Type.Optional(Type.String({ description: "Optional card status filter." })),
    agentId: Type.Optional(Type.String({ description: "Optional agent id filter." })),
    tenant: Type.Optional(Type.String({ description: "Optional tenant filter." })),
    boardId: Type.Optional(Type.String({ description: "Optional board id filter." })),
    limit: Type.Optional(Type.Number({ description: "Maximum cards to return. Default 50." })),
    updatedSince: Type.Optional(
      Type.Number({ description: "Only cards updated at or after this epoch ms." }),
    ),
    refreshDiagnostics: Type.Optional(
      Type.Boolean({ description: "Refresh stored diagnostics before listing." }),
    ),
    includeArchived: Type.Optional(
      Type.Boolean({ description: "Include archived cards. Default false." }),
    ),
    operatorCommentUnanswered: Type.Optional(
      Type.Boolean({
        description: "true: only cards whose newest comment is the operator's.",
      }),
    ),
  }),
  create: strictObject({
    title: Type.String({ description: "Card title." }),
    notes: Type.Optional(
      Type.String({ description: "Card notes or acceptance criteria (Markdown)." }),
    ),
    summary: Type.Optional(
      Type.String({
        description: "1-3 plain sentences for the operator: what this is and why.",
      }),
    ),
    sourceUrl: Type.Optional(
      Type.String({
        description:
          "Where the work came from. A GitHub issue URL makes the node ticket's PR close that issue.",
      }),
    ),
    status: Type.Optional(Type.String({ description: "Initial status." })),
    priority: Type.Optional(Type.String({ description: "low, normal, high, or urgent." })),
    labels: Type.Optional(Type.Array(Type.String(), { description: "Card labels." })),
    kind: Type.Optional(
      Type.Union(
        WORKBOARD_CARD_KINDS.map((kind) => Type.Literal(kind)),
        {
          description:
            "What the card is for; default task. A spec on a board with a key opens the next release. A retro is numbered RETRO-<n> on any board and never starts.",
        },
      ),
    ),
    seq: Type.Optional(
      Type.Integer({
        minimum: 0,
        description:
          "On a board with a key: this card's number in the current release, e.g. a spec ticket's file number. Default: the next free number.",
      }),
    ),
    agentId: Type.Optional(Type.String({ description: "Assigned agent id." })),
    parents: Type.Optional(Type.Array(Type.String(), { description: "Parent card ids." })),
    token: Type.Optional(Type.String({ description: "Claim token for claimed parent cards." })),
    tenant: Type.Optional(Type.String({ description: "Soft tenant namespace." })),
    boardId: Type.Optional(Type.String({ description: "Soft board namespace." })),
    createdByCardId: Type.Optional(
      Type.String({ description: "Parent card that created this card." }),
    ),
    idempotencyKey: Type.Optional(
      Type.String({
        description: "Reuse this key when retrying to avoid creating a duplicate card.",
      }),
    ),
    skills: Type.Optional(Type.Array(Type.String(), { description: "Suggested skills." })),
    touches: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Repo-relative files or directories a node ticket will change. Its start waits while an open node ticket touching an overlapping path has not merged its PR.",
      }),
    ),
    workspace: workspaceField(),
    maxRuntimeSeconds: Type.Optional(Type.Number({ description: "Run timeout seconds." })),
    maxRetries: Type.Optional(Type.Number({ description: "Retry budget." })),
    scheduledAt: Type.Optional(Type.Number({ description: "Unix epoch milliseconds." })),
  }),
  link: strictObject({
    parentId: cardIdField(),
    childId: cardIdField(),
    token: Type.Optional(
      Type.String({ description: "Claim token for claimed parent or child cards." }),
    ),
  }),
  claim: strictObject({
    id: cardIdField(),
    ttlSeconds: Type.Optional(Type.Number({ description: "Claim TTL in seconds." })),
  }),
  heartbeat: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    note: Type.Optional(Type.String({ description: "Optional compact progress note (Markdown)." })),
  }),
  release: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    status: Type.Optional(Type.String({ description: "Omit: clear claim only, preserve status." })),
  }),
  comment: strictObject({
    id: cardIdField(),
    body: Type.String({ description: "Comment body (Markdown)." }),
    token: ScopedClaimTokenField,
  }),
  proof: strictObject({
    id: cardIdField(),
    status: Type.Optional(Type.String({ description: "passed, failed, skipped, or unknown." })),
    label: Type.Optional(Type.String({ description: "Proof label." })),
    command: Type.Optional(Type.String({ description: "Command or exact step run." })),
    url: Type.Optional(Type.String({ description: "Proof or artifact URL." })),
    note: Type.Optional(Type.String({ description: "Short proof note." })),
    artifactPath: Type.Optional(Type.String({ description: "Optional local artifact path." })),
    token: ScopedClaimTokenField,
  }),
  complete: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    summary: Type.Optional(
      Type.String({
        description:
          "Completion summary (Markdown). Replaces the card's operator summary, so keep it to 1-3 plain sentences; put details in a comment.",
      }),
    ),
    proofId: Type.Optional(
      Type.String({
        description: "Proof id returned by workboard_proof when resolving that pending proof.",
      }),
    ),
    proof: Type.Optional(
      strictObject({
        status: Type.Optional(Type.String({ description: "passed, failed, skipped, or unknown." })),
        label: Type.Optional(Type.String({ description: "Proof label." })),
        command: Type.Optional(Type.String({ description: "Command or step run." })),
        url: Type.Optional(Type.String({ description: "Proof URL." })),
        note: Type.Optional(Type.String({ description: "Proof note." })),
      }),
    ),
    artifacts: Type.Optional(
      Type.Array(
        strictObject({
          label: Type.Optional(Type.String()),
          url: Type.Optional(Type.String()),
          path: Type.Optional(Type.String()),
          mimeType: Type.Optional(Type.String()),
        }),
      ),
    ),
    createdCardIds: Type.Optional(
      Type.Array(Type.String(), { description: "Cards created during this run." }),
    ),
  }),
  verify: strictObject({
    id: cardIdField(),
    scope: Type.String({ description: "What you checked, and how." }),
    outcome: Type.Union(
      WORKBOARD_VERIFICATION_OUTCOMES.map((outcome) => Type.Literal(outcome)),
      { description: "Your conclusion." },
    ),
    proofId: Type.Optional(Type.String({ description: "Worker proof record you checked." })),
    artifactId: Type.Optional(Type.String({ description: "Artifact you checked." })),
    runId: Type.Optional(Type.String({ description: "Run whose result you checked." })),
    note: Type.Optional(Type.String({ description: "Short finding." })),
    url: Type.Optional(Type.String({ description: "http(s) link to your check." })),
    token: ScopedClaimTokenField,
  }),
  attachment_add: strictObject({
    id: cardIdField(),
    fileName: Type.String({ description: "Attachment file name." }),
    contentBase64: Type.String({ description: "Base64 attachment content." }),
    mimeType: Type.Optional(Type.String({ description: "Attachment MIME type." })),
    note: Type.Optional(Type.String({ description: "Optional attachment note." })),
    token: ScopedClaimTokenField,
  }),
  attachment_read: strictObject({
    id: Type.String({ description: "Attachment id." }),
  }),
  attachment_delete: strictObject({
    id: cardIdField(),
    attachmentId: Type.String({ description: "Attachment id." }),
    token: ScopedClaimTokenField,
  }),
  block: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    reason: Type.Optional(Type.String({ description: "Blocker summary (Markdown)." })),
  }),
  move: strictObject({
    id: cardIdField(),
    status: Type.Optional(
      Type.Union(
        WORKBOARD_STATUSES.map((status) => Type.Literal(status)),
        { description: "Target Workboard status." },
      ),
    ),
    priority: Type.Optional(Type.String({ description: "low, normal, high, or urgent." })),
    addLabels: Type.Optional(
      Type.Array(Type.String(), { description: "Labels to add; existing ones stay." }),
    ),
    removeLabels: Type.Optional(
      Type.Array(Type.String(), { description: "Labels to remove; missing ones are ignored." }),
    ),
    token: claimTokenField("Claim token for claimed cards."),
  }),
  reverify: strictObject({ id: cardIdField() }),
  reference: strictObject({
    id: cardIdField(),
    targetCardId: Type.String({ description: "Id of the card to reference." }),
    token: ScopedClaimTokenField,
  }),
  read: strictObject({
    id: cardIdField(),
    token: claimTokenField(),
    commentIds: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Return only these comments in full, by id from omittedComments, instead of the card.",
      }),
    ),
    diffPath: Type.Optional(
      Type.String({
        description:
          "Return only this file's diff in a node ticket round instead of the card. The path must be in the round's recorded changes. Reads the Gateway's clone, so it works before the round reaches GitHub.",
      }),
    ),
    round: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: "Round for diffPath. Default: the newest round with recorded changes.",
      }),
    ),
  }),
  escalate: strictObject({
    id: cardIdField(),
  }),
  grill_done: strictObject({
    cardId: Type.Optional(
      Type.String({ description: "Workboard card id; found from this session when left out." }),
    ),
    handoff: Type.String({
      description:
        "The result handoff (Markdown): settled decisions, agreed terms, open risks, and what the ticket session should do next.",
    }),
  }),
};

export function createWorkboardTools(params: {
  context?: OpenClawPluginToolContext;
  store: WorkboardStore;
  health?: WorkboardHealthReader;
  gateway?: Parameters<typeof createWorkboardOrchestrationTools>[0]["gateway"] &
    NodeTicketStopGateway;
}): AnyAgentTool[] {
  const { store } = params;
  const ownerId = contextOwner(params.context);
  const runId = params.context?.runId;
  const commentSource = normalizeCommentSource(
    params.context?.agentId ? `agent:${params.context.agentId}` : undefined,
  );
  // Every agent tool mutation and comment is an agent's, including one without an agent id.
  const actor = commentSource && commentSource !== "operator" ? commentSource : "agent:unknown";
  const { readScopedCardToolParams, scopedCardMutation, claimedCardMutation } =
    createWorkboardCardMutations(store, ownerId, runId);
  const scopedComment = scopedCardMutation((id, record, scope) =>
    store.addComment(id, { body: record.body }, scope, actor, params.context?.sessionKey),
  );
  const tools: AnyAgentTool[] = [
    {
      name: "workboard_list",
      label: "Workboard List",
      description:
        "List Workboard cards with compact claim and diagnostic state (kind and severity; workboard_read has the detail). operatorCommentUnanswered marks a card whose newest comment is the operator's, and as a filter returns only those. Use before choosing or routing board work.",
      parameters: toolSchemas.list,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        if (record.refreshDiagnostics === true) {
          await store.refreshDiagnostics();
        }
        const status = typeof record.status === "string" ? record.status : undefined;
        const agentId = typeof record.agentId === "string" ? record.agentId : undefined;
        const tenant = typeof record.tenant === "string" ? record.tenant : undefined;
        const boardId = typeof record.boardId === "string" ? record.boardId : undefined;
        const limit = resolveIntegerOption(record.limit, 50, { min: 1, max: 200 });
        const updatedSince = typeof record.updatedSince === "number" ? record.updatedSince : 0;
        const startHeld = await store.startHeld();
        const cards = (await store.list({ boardId }))
          .filter((card) => record.includeArchived === true || !card.metadata?.archivedAt)
          .filter((card) => !status || card.status === status)
          .filter((card) => !agentId || card.agentId === agentId)
          .filter((card) => !tenant || card.metadata?.automation?.tenant === tenant)
          .filter((card) => card.updatedAt >= updatedSince)
          .filter(
            (card) => record.operatorCommentUnanswered !== true || operatorCommentUnanswered(card),
          )
          .slice(0, limit)
          .map((card) => summarizeCard(card, startHeld));
        return jsonResult({ cards });
      },
    },
    {
      name: "workboard_create",
      label: "Workboard Create",
      description:
        "Create a Workboard card, optionally with parent dependencies, tenant, skills, workspace, and key to prevent duplicate requests. Sessions boards do not hold cards; use workboard_sessions_board_read/update/move for them.",
      parameters: toolSchemas.create,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        normalizeCappedStringList(record.parents, "parents");
        return jsonResult({
          card: redactCard(
            await store.create(record, { ownerId, token: record.token as string | undefined }),
          ),
        });
      },
    },
    {
      name: "workboard_link",
      label: "Workboard Link",
      description:
        "Link a parent card to a child card so the child becomes ready only after parents are done.",
      parameters: toolSchemas.link,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const parentId = readStringParam(record, "parentId", { required: true });
        const childId = readStringParam(record, "childId", { required: true });
        const token = record.token as string | undefined;
        return jsonResult({
          card: redactCard(
            await store.linkCards(
              (await store.requireCardByIdOrPrefix(parentId)).id,
              (await store.requireCardByIdOrPrefix(childId)).id,
              { ownerId, token },
            ),
          ),
        });
      },
    },
    {
      name: "workboard_reference",
      label: "Workboard Reference",
      description:
        "Reference another card from a card with a relates_to link, without a dependency. The card's Prototype and Screenshots tabs then also show the referenced card's committed files, for example an accepted prototype on the card that builds its decision. Returns the card's referenced card ids.",
      parameters: toolSchemas.reference,
      execute: async (_toolCallId, rawParams) => {
        const { record, id, scope } = await readScopedCardToolParams(rawParams);
        const targetCardId = readStringParam(record, "targetCardId", { required: true });
        if (targetCardId === id) {
          throw new Error("a card cannot reference itself.");
        }
        const target = await store.get(targetCardId);
        if (!target) {
          throw new Error(`card not found: ${targetCardId}`);
        }
        const card = await store.addLink(
          id,
          { type: "relates_to", targetCardId, title: target.title },
          scope,
        );
        return jsonResult({
          card: summarizeCard(card, await store.startHeld()),
          references: relatedCardIds(card),
        });
      },
    },
    {
      name: "workboard_read",
      label: "Workboard Read",
      description:
        "Read one Workboard card: its derived stage, the card with the newest comments in full (older ones listed in omittedComments), and bounded worker context. With diffPath, read one changed file's diff in a node ticket round instead.",
      parameters: toolSchemas.read,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const id = readStringParam(record, "id", { required: true });
        const commentIds = readStringArrayParam(record, "commentIds");
        const diffPath = readStringParam(record, "diffPath");
        if (diffPath) {
          const card = await store.requireCardByIdOrPrefix(id);
          const round = readNumberParam(record, "round", { nonNegativeInteger: true });
          const read = await readNodeTicketChangeDiff(card, round, diffPath);
          // Agent tool results are cut far below the drawer's cap; keep the head and say so.
          const truncated = read.truncated || read.diff.length > AGENT_DIFF_CHARS;
          return jsonResult({
            path: diffPath,
            round: read.round,
            diff: truncated ? truncateUtf16Safe(read.diff, AGENT_DIFF_CHARS) : read.diff,
            truncated,
          });
        }
        if (commentIds?.length) {
          const wanted = new Set(commentIds);
          const card = await store.requireCardByIdOrPrefix(id);
          return jsonResult({
            comments: (redactCard(card).metadata?.comments ?? []).filter((comment) =>
              wanted.has(comment.id),
            ),
          });
        }
        const { card, workerContext } = await store.readWithWorkerContext(id, {
          allowPrefix: true,
        });
        return jsonResult(agentReadPayload(card, workerContext, await store.startHeld()));
      },
    },
    {
      name: "workboard_claim",
      label: "Workboard Claim",
      description:
        "Claim a Workboard card for this agent and move backlog/todo cards into running. Returns a claim token for heartbeats and release.",
      parameters: toolSchemas.claim,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const id = readStringParam(record, "id", { required: true });
        const card = await store.requireCardByIdOrPrefix(id);
        const claimed = await store.claim(card.id, {
          ownerId,
          ttlSeconds: record.ttlSeconds,
        });
        return jsonResult({ ...claimed, card: redactCard(claimed.card) });
      },
    },
    {
      name: "workboard_heartbeat",
      label: "Workboard Heartbeat",
      description:
        "Refresh this agent's Workboard claim heartbeat. Use during long-running card work so diagnostics do not mark it stale.",
      parameters: toolSchemas.heartbeat,
      execute: scopedCardMutation((id, record, scope) =>
        store.heartbeat(id, { ...scope, note: record.note }),
      ),
    },
    {
      name: "workboard_release",
      label: "Workboard Release",
      description:
        "Release this agent's Workboard claim. Omitting status only clears the claim and preserves the current card status, including running. Pass status (e.g. todo, ready, or review) to pause or hand off work.",
      parameters: toolSchemas.release,
      execute: scopedCardMutation((id, record, scope) =>
        store.releaseClaim(id, { ...scope, status: record.status }, actor),
      ),
    },
    {
      name: "workboard_comment",
      label: "Workboard Comment",
      description: "Append a compact comment to a Workboard card.",
      parameters: toolSchemas.comment,
      execute: async (toolCallId, rawParams) => {
        const record = asRecord(rawParams);
        const card = await store.requireCardByIdOrPrefix(
          readStringParam(record, "id", { required: true }),
        );
        const claim = card.metadata?.claim;
        if (
          !claim ||
          claim.ownerId === ownerId ||
          !(await commentsForOperator(store, params.context, card))
        ) {
          return await scopedComment(toolCallId, rawParams);
        }
        return jsonResult({
          card: redactCard(
            await store.addComment(
              card.id,
              { body: record.body },
              undefined,
              actor,
              params.context?.sessionKey,
            ),
          ),
        });
      },
    },
    {
      name: "workboard_escalate",
      label: "Workboard Escalate",
      description:
        "Record that a node ticket's open questions were passed to the operator, so later reviews of this questions round skip the card (handoff.escalatedAt). Adds no comment and does not move the card.",
      parameters: toolSchemas.escalate,
      execute: scopedCardMutation((id) => store.escalateNodeTicketQuestions(id)),
    },
    {
      name: "workboard_proof",
      label: "Workboard Proof",
      description:
        "Attach proof or artifact metadata to a Workboard card after running tests, checks, or producing screenshots/logs. Returns proofId; pass it to workboard_complete when that call reports the terminal status for this proof.",
      parameters: toolSchemas.proof,
      execute: async (_toolCallId, rawParams) => {
        const { record, id, scope } = await readScopedCardToolParams(rawParams);
        const hasArtifact =
          (typeof record.artifactPath === "string" && record.artifactPath.trim() !== "") ||
          (typeof record.url === "string" && record.url.trim() !== "");
        const card = hasArtifact
          ? await store.addProofWithArtifact(
              id,
              record,
              {
                label: record.label,
                path: record.artifactPath,
                url: record.url,
              },
              scope,
            )
          : await store.addProof(id, record, scope);
        return redactedProofResult(card);
      },
    },
    {
      name: "workboard_complete",
      label: "Workboard Complete",
      description:
        "Complete a claimed Workboard card with a structured summary, proof, artifacts, and created-card manifest.",
      parameters: toolSchemas.complete,
      execute: claimedCardMutation((id, record, scope) => store.complete(id, record, scope, actor)),
    },
    {
      name: "workboard_verify",
      label: "Workboard Verify",
      description:
        "Record your check of a Workboard card's result: what you checked and what you concluded. Evidence only; it never changes the card's status.",
      parameters: toolSchemas.verify,
      execute: scopedCardMutation((id, record, scope) => store.verify(id, record, scope)),
    },
    {
      name: "workboard_reverify",
      label: "Workboard Reverify",
      description:
        "Re-run the verification of a node ticket waiting in review on an imported round, when it could not finish or its summary starts with `No full-suite proof:`. Only the board's operator delegate may, once per round.",
      parameters: toolSchemas.reverify,
      execute: scopedCardMutation((id) => store.dropNodeVerification(id, actor)),
    },
    {
      name: "workboard_attachment_add",
      label: "Workboard Attachment Add",
      description:
        "Store a small Workboard attachment in plugin SQLite KV and link it to the card.",
      parameters: toolSchemas.attachment_add,
      execute: scopedCardMutation((id, record, scope) =>
        store.addAttachment(id, record, scope, params.context?.assertInputCommitAllowed),
      ),
    },
    {
      name: "workboard_attachment_read",
      label: "Workboard Attachment Read",
      description: "Read one Workboard attachment from plugin SQLite KV.",
      parameters: toolSchemas.attachment_read,
      execute: async (_toolCallId, rawParams) => {
        const id = readStringParam(rawParams as Record<string, unknown>, "id", {
          required: true,
        });
        const attachment = await store.getAttachment(id);
        if (!attachment) {
          throw new Error(`attachment not found: ${id}`);
        }
        return jsonResult(attachment);
      },
    },
    {
      name: "workboard_attachment_delete",
      label: "Workboard Attachment Delete",
      description: "Delete one Workboard attachment from plugin SQLite KV and the card index.",
      parameters: toolSchemas.attachment_delete,
      execute: scopedCardMutation((id, record, scope) => {
        const attachmentId = readStringParam(record, "attachmentId", { required: true });
        return store.deleteAttachment(id, attachmentId, scope);
      }),
    },
    {
      name: "workboard_block",
      label: "Workboard Block",
      description: "Block a claimed Workboard card with a durable reason and release the claim.",
      parameters: toolSchemas.block,
      execute: claimedCardMutation((id, record, scope) => store.block(id, record, scope)),
    },
    {
      name: "workboard_unblock",
      label: "Workboard Unblock",
      description: "Move a blocked Workboard card back to todo after adding enough context.",
      parameters: CardIdSchema,
      execute: scopedCardMutation((id, _record, scope) => store.unblock(id, scope)),
    },
    {
      name: "workboard_move",
      label: "Workboard Move",
      description:
        "Move a Workboard card to another status, change its priority, add or remove labels, or any combination; at least one of status, priority, addLabels, or removeLabels is required. `class:` labels route node tickets and stay operator-only, except that the board's operator delegate may swap `class:docs` for a rung a code class. Claimed cards require matching claim scope.",
      parameters: toolSchemas.move,
      execute: scopedCardMutation(async (id, record, scope) => {
        if (
          record.status === undefined &&
          record.priority === undefined &&
          record.addLabels === undefined &&
          record.removeLabels === undefined
        ) {
          throw new Error(
            "workboard_move needs at least one of status, priority, addLabels, or removeLabels.",
          );
        }
        const forOperator = await answersOperatorInThread(store, params.context, id);
        if (
          !forOperator &&
          (record.status === "todo" || record.status === "ready") &&
          (await reworkWithoutReviewComment(store, id))
        ) {
          // An agent that moves first leaves the round in backlog and reports it
          // started (GLB-1.67 on 2026-12-11); the operator can still comment later.
          throw new Error(
            "A rework needs its review comment first: post what should change with workboard_comment, then move the card to todo.",
          );
        }
        return await store.move(id, record.status, undefined, scope, {
          actor: forOperator ? undefined : actor,
          priority: record.priority,
          addLabels: record.addLabels,
          removeLabels: record.removeLabels,
        });
      }),
    },
    {
      name: "workboard_stop",
      label: "Workboard Stop",
      description:
        "Stop a node ticket's running round, as the operator's Stop does: the card goes back to todo and a restart continues in the same worktree. Only for the operator, from the card's own chat thread.",
      parameters: CardIdOnlySchema,
      execute: async (_toolCallId, rawParams) => {
        const id = readStringParam(rawParams as Record<string, unknown>, "id", { required: true });
        if (!params.gateway || !(await answersOperatorInThread(store, params.context, id))) {
          throw new Error(
            "workboard_stop works only in the card's own chat thread, when the operator asks to stop the round; the operator can also stop it in the Control UI.",
          );
        }
        const stopped = await stopNodeTicket(store, params.gateway, id);
        return jsonResult({ card: summarizeCard(stopped, await store.startHeld()) });
      },
    },
    {
      name: "workboard_grill_done",
      label: "Workboard Grill Done",
      description:
        "Hand the result of the grilling this session runs back to its Workboard node ticket, once the operator confirmed a shared understanding. The ticket's own session resumes with the handoff. Only the grill session Workboard created for the card can call it.",
      parameters: toolSchemas.grill_done,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const handoff = readStringParam(record, "handoff", { required: true });
        const cardId = readStringParam(record, "cardId");
        const card = await store.settleNodeGrill({
          ...(cardId ? { cardId } : {}),
          sessionKey: params.context?.sessionKey,
          result: handoff,
        });
        return jsonResult({ card: summarizeCard(card, await store.startHeld()) });
      },
    },
    ...createWorkboardOrchestrationTools({
      store,
      ownerId,
      runId,
      actor,
      agentId: params.context?.agentId,
      health: params.health,
      gateway: params.gateway,
      context: params.context,
    }),
  ];
  for (const tool of tools) {
    const execute = tool.execute;
    const cardIds = cardIdParams(tool.parameters);
    tool.execute = (toolCallId, rawParams, ...rest) =>
      store.runOperation(async () =>
        execute(toolCallId, await resolveCardIdParams(store, cardIds, rawParams), ...rest),
      );
  }
  return tools;
}

/** A round handed back for review, or published, that a move to todo would rework with no instructions. */
async function reworkWithoutReviewComment(store: WorkboardStore, id: string): Promise<boolean> {
  const card = await store.get(id);
  if (!card || card.status === "todo" || card.status === "ready") {
    return false;
  }
  const phase = nodeTicketTarget(card)?.worktree?.handoff?.phase;
  return (
    (phase === "imported" || phase === "published") && nodeTicketReviewComments(card).length === 0
  );
}

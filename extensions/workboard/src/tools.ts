import {
  WORKBOARD_CARD_KINDS,
  WORKBOARD_STATUSES,
  WORKBOARD_VERIFICATION_OUTCOMES,
  type WorkboardCard,
} from "@openclaw/workboard-contract";
import { jsonResult, readStringArrayParam, readStringParam } from "openclaw/plugin-sdk/core";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Type } from "typebox";
import { redactCard } from "./card-redaction.js";
import { workboardCardStage } from "./card-stage.js";
import { answersOperatorInThread } from "./feed-answer.js";
import type { WorkboardHealthReader } from "./health.js";
import { relatedCardIds } from "./node-ticket-artifacts.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import { normalizeCommentSource } from "./store-value-normalizers.js";
import type { WorkboardStore } from "./store.js";
import {
  cardIdField,
  claimTokenField,
  createWorkboardCardMutations,
  strictObject,
  workspaceField,
} from "./tools-card-mutations.js";
import { createWorkboardOrchestrationTools } from "./tools-orchestration.js";

function contextOwner(ctx: OpenClawPluginToolContext | undefined): string {
  return ctx?.agentId || ctx?.sessionKey || ctx?.sessionId || "agent";
}

function summarizeCard(card: WorkboardCard) {
  return {
    id: card.id,
    title: card.title,
    status: card.status,
    priority: card.priority,
    labels: card.labels,
    kind: card.kind ?? "task",
    agentId: card.agentId,
    tenant: card.metadata?.automation?.tenant,
    boardId: card.metadata?.automation?.boardId ?? "default",
    parents: card.metadata?.links
      ?.filter((link) => link.type === "parent" && link.targetCardId)
      .map((link) => link.targetCardId),
    children: card.metadata?.links
      ?.filter((link) => link.type === "child" && link.targetCardId)
      .map((link) => link.targetCardId),
    claim: card.metadata?.claim
      ? {
          ownerId: card.metadata.claim.ownerId,
          claimedAt: card.metadata.claim.claimedAt,
          lastHeartbeatAt: card.metadata.claim.lastHeartbeatAt,
          expiresAt: card.metadata.claim.expiresAt,
        }
      : undefined,
    diagnostics: card.metadata?.diagnostics,
    archivedAt: card.metadata?.archivedAt,
    stage: workboardCardStage(card),
    // Any comment after the operator's answers it: an agent's, a verdict, a research result.
    operatorCommentUnanswered: card.metadata?.comments?.at(-1)?.source === "operator" || undefined,
    updatedAt: card.updatedAt,
  };
}

/**
 * Full comment bodies a `workboard_read` returns, newest first. Agent tool
 * results are cut at 16k-64k characters by model context, and a long-lived
 * card's comments alone reach 40k, which hid the handoff behind them. The
 * budget keeps the latest questions round whole; older comments go out as
 * stubs with their first line, which `commentIds` reads in full.
 */
const READ_COMMENT_BODY_BUDGET_CHARS = 12_000;
const OMITTED_COMMENT_FIRST_LINE_CHARS = 160;

function commentFirstLine(body: string): string {
  const line = body.split("\n", 1)[0] ?? "";
  return line.length <= OMITTED_COMMENT_FIRST_LINE_CHARS
    ? line
    : `${truncateUtf16Safe(line, OMITTED_COMMENT_FIRST_LINE_CHARS - 1)}…`;
}

/**
 * The card as an agent reads it: derived `stage` first, the automation record
 * ahead of the comments, comments bounded to the newest that fit the budget,
 * and the worker context, which repeats the notes, last. A truncated result
 * then loses the redundant tail, not the state the agent decides on.
 */
function agentReadPayload(card: WorkboardCard, workerContext: string) {
  const redacted = redactCard(card);
  const comments = redacted.metadata?.comments ?? [];
  let kept = 0;
  let chars = 0;
  for (const comment of comments.toReversed()) {
    chars += comment.body.length;
    if (kept > 0 && chars > READ_COMMENT_BODY_BUDGET_CHARS) {
      break;
    }
    kept += 1;
  }
  const omitted = comments.slice(0, comments.length - kept);
  const { automation, comments: _comments, ...rest } = redacted.metadata ?? {};
  const metadata = redacted.metadata && {
    ...(automation ? { automation } : {}),
    ...rest,
    ...(redacted.metadata.comments ? { comments: comments.slice(omitted.length) } : {}),
  };
  return {
    stage: workboardCardStage(card),
    ...(omitted.length
      ? {
          omittedComments: omitted.map((comment) => ({
            id: comment.id,
            createdAt: comment.createdAt,
            firstLine: commentFirstLine(comment.body),
            chars: comment.body.length,
          })),
        }
      : {}),
    card: { ...redacted, ...(metadata ? { metadata } : {}) },
    workerContext,
  };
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

const ScopedClaimTokenField = claimTokenField("Claim token for claimed cards.");

const CardIdSchema = strictObject({
  id: cardIdField(),
  token: claimTokenField(),
});

// Schemas are module-owned; each factory call binds fresh execution and claim authority.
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
    parentId: Type.String({ description: "Parent card id." }),
    childId: Type.String({ description: "Child card id." }),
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
    claims: Type.Optional(
      Type.Array(
        strictObject({
          statement: Type.String({ description: "One thing you claim the result does." }),
          proofId: Type.Optional(
            Type.String({ description: "Existing proof id that backs this claim." }),
          ),
        }),
        {
          description:
            "Optional itemized claims, recorded as your claims; completion never waits on them.",
        },
      ),
    ),
  }),
  verify: strictObject({
    id: cardIdField(),
    scope: Type.String({ description: "What you checked, and how." }),
    outcome: Type.Union(
      WORKBOARD_VERIFICATION_OUTCOMES.map((outcome) => Type.Literal(outcome)),
      { description: "Your conclusion." },
    ),
    claimId: Type.Optional(Type.String({ description: "Claim record you checked." })),
    proofId: Type.Optional(Type.String({ description: "Proof record you checked." })),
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
}): AnyAgentTool[] {
  const { store } = params;
  const ownerId = contextOwner(params.context);
  const runId = params.context?.runId;
  const commentSource = normalizeCommentSource(
    params.context?.agentId ? `agent:${params.context.agentId}` : undefined,
  );
  // Every agent tool mutation is an agent's, including one without an agent id.
  const actor = commentSource && commentSource !== "operator" ? commentSource : "agent:unknown";
  const { readScopedCardToolParams, scopedCardMutation, claimedCardMutation } =
    createWorkboardCardMutations(store, ownerId, runId);
  const tools: AnyAgentTool[] = [
    {
      name: "workboard_list",
      label: "Workboard List",
      description:
        "List Workboard cards with compact claim and diagnostic state. operatorCommentUnanswered marks a card whose newest comment is the operator's. Use before choosing or routing board work.",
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
        const cards = (await store.list({ boardId }))
          .filter((card) => record.includeArchived === true || !card.metadata?.archivedAt)
          .filter((card) => !status || card.status === status)
          .filter((card) => !agentId || card.agentId === agentId)
          .filter((card) => !tenant || card.metadata?.automation?.tenant === tenant)
          .filter((card) => card.updatedAt >= updatedSince)
          .slice(0, limit)
          .map(summarizeCard);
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
          card: redactCard(await store.linkCards(parentId, childId, { ownerId, token })),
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
        return jsonResult({ card: summarizeCard(card), references: relatedCardIds(card) });
      },
    },
    {
      name: "workboard_read",
      label: "Workboard Read",
      description:
        "Read one Workboard card: its derived stage, the card with the newest comments in full (older ones listed in omittedComments), and bounded worker context.",
      parameters: toolSchemas.read,
      execute: async (_toolCallId, rawParams) => {
        const record = rawParams as Record<string, unknown>;
        const id = readStringParam(record, "id", { required: true });
        const commentIds = readStringArrayParam(record, "commentIds");
        if (commentIds?.length) {
          const wanted = new Set(commentIds);
          const card = await store.get(id);
          if (!card) {
            throw new Error(`card not found: ${id}`);
          }
          return jsonResult({
            comments: (redactCard(card).metadata?.comments ?? []).filter((comment) =>
              wanted.has(comment.id),
            ),
          });
        }
        const { card, workerContext } = await store.readWithWorkerContext(id);
        return jsonResult(agentReadPayload(card, workerContext));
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
        const claimed = await store.claim(id, {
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
      execute: scopedCardMutation((id, record, scope) =>
        store.addComment(
          id,
          { body: record.body },
          scope,
          commentSource,
          params.context?.sessionKey,
        ),
      ),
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
        "Move a Workboard card to another status, change its priority, add or remove labels, or any combination; at least one of status, priority, addLabels, or removeLabels is required. `class:` labels route node tickets and stay operator-only. Claimed cards require matching claim scope.",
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
        return await store.move(id, record.status, undefined, scope, {
          actor: (await answersOperatorInThread(store, params.context, id)) ? undefined : actor,
          priority: record.priority,
          addLabels: record.addLabels,
          removeLabels: record.removeLabels,
        });
      }),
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
        return jsonResult({ card: summarizeCard(card) });
      },
    },
    ...createWorkboardOrchestrationTools({
      store,
      ownerId,
      runId,
      actor,
      agentId: params.context?.agentId,
      health: params.health,
    }),
  ];
  for (const tool of tools) {
    const execute = tool.execute;
    tool.execute = (...args) => store.runOperation(() => execute(...args));
  }
  return tools;
}

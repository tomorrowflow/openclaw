import type { WorkboardCard, WorkboardOrchestrationSettings } from "@openclaw/workboard-contract";
import { importedAcceptBaseCheck } from "./node-ticket-acceptance.js";
import { appendComment, assertCanMutateClaimedCard, cardBoardId } from "./store-card-helpers.js";
import { workboardClassRung, workboardTaskClass } from "./store-constants.js";
import { WorkboardEnrichmentStore } from "./store-enrichment.js";
import type {
  WorkboardAgentActor,
  WorkboardMutationScope,
  WorkboardPromoteInput,
} from "./store-inputs.js";
import { clearDiagnostics } from "./store-normalizers.js";
import { normalizeCappedStringList } from "./store-string-lists.js";
import { normalizeBoundedString } from "./store-value-normalizers.js";

const isClassLabel = (label: string) => label.startsWith("class:");

// Classes whose gate a relabel from docs must never route a round into.
const GATED_CLASSES = new Set(["security", "web-security", "evaluation"]);

const DELEGATE_RELABEL_REFUSAL =
  "The operator delegate may only relabel class:docs to a rung a code class of the board (never security, web-security, or evaluation); the operator makes any other class change.";

/**
 * The dispatcher routes node tickets on `class:` labels, so only the operator
 * sets or clears them; agents move labels around them. The board's operator
 * delegate may fix one routing mistake: `class:docs` on a card whose change is
 * code, swapped for a class the board holds at rung a. Rung a is the strictest
 * gate, so the round it decides next never waits for less than before.
 */
function assertClassLabelChange(
  addLabels: string[],
  removeLabels: string[],
  actor: WorkboardAgentActor | undefined,
  board: WorkboardOrchestrationSettings | undefined,
): string {
  const added = addLabels.filter(isClassLabel);
  const removed = removeLabels.filter(isClassLabel);
  const delegate = board?.operatorDelegate;
  if (!delegate || actor !== `agent:${delegate.agentId}`) {
    const field = added.length > 0 ? "addLabels" : "removeLabels";
    throw new Error(
      `${field} cannot change ${added[0] ?? removed[0]}: class labels are operator-only.`,
    );
  }
  const to = workboardTaskClass(added);
  if (
    added.length !== 1 ||
    added[0] !== `class:${to}` ||
    removed.length !== 1 ||
    removed[0] !== "class:docs" ||
    !to ||
    GATED_CLASSES.has(to) ||
    workboardClassRung(board, added)?.rung !== "a"
  ) {
    throw new Error(DELEGATE_RELABEL_REFUSAL);
  }
  return `Relabeled class:docs to class:${to} by ${delegate.agentId} for the operator (board delegation).`;
}

export class WorkboardPromoteStore extends WorkboardEnrichmentStore {
  async move(
    id: string,
    status: unknown,
    position: unknown,
    scope?: WorkboardMutationScope,
    options: {
      expectedUpdatedAt?: number;
      assertOwnerCurrent?: () => void;
      actor?: WorkboardAgentActor;
      priority?: unknown;
      addLabels?: unknown;
      removeLabels?: unknown;
    } = {},
  ): Promise<WorkboardCard> {
    const addLabels = normalizeCappedStringList(options.addLabels, "labels");
    const removeLabels = normalizeCappedStringList(options.removeLabels, "labels");
    const relabelNotice = [...addLabels, ...removeLabels].some(isClassLabel)
      ? assertClassLabelChange(
          addLabels,
          removeLabels,
          options.actor,
          await this.boardOrchestration(cardBoardId(await this.requireCard(id))),
        )
      : undefined;
    const changesLabels = options.addLabels !== undefined || options.removeLabels !== undefined;
    const baseCheck =
      options.actor && status === "done"
        ? await importedAcceptBaseCheck(await this.requireCard(id))
        : undefined;
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(
        id,
        (current) => {
          // Recheck after every cross-host CAS conflict so a worker cannot move
          // a card claimed between the read and write.
          assertCanMutateClaimedCard(current, scope);
          if (relabelNotice && !current.labels.includes("class:docs")) {
            throw new Error(DELEGATE_RELABEL_REFUSAL);
          }
          return {
            status,
            position,
            priority: options.priority,
            labels: changesLabels
              ? [...current.labels.filter((label) => !removeLabels.includes(label)), ...addLabels]
              : undefined,
            ...(relabelNotice
              ? {
                  metadata: {
                    ...current.metadata,
                    comments: appendComment(current.metadata?.comments, relabelNotice),
                  },
                }
              : {}),
          };
        },
        {
          allowMetadataDependencyLinks: false,
          enforceStatusHolds: true,
          expectedUpdatedAt: options.expectedUpdatedAt,
          actor: options.actor,
          baseCheck,
        },
      );
      return result.card;
    }, options.assertOwnerCurrent);
  }

  async promote(
    id: string,
    input: WorkboardPromoteInput = {},
    scope?: WorkboardMutationScope | null,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(async () => {
      const reason = normalizeBoundedString(input.reason, undefined, 1000, "promote reason");
      const result = await this.updateLatestCard(
        id,
        (current) => {
          if (current.status !== "todo") {
            throw new Error(`Cannot promote Workboard card in ${current.status}; expected todo.`);
          }
          assertCanMutateClaimedCard(current, scope === null ? undefined : scope);
          return {
            status: "ready",
            metadata: {
              ...clearDiagnostics(current.metadata, ["stranded_ready", "blocked_too_long"]),
              comments: appendComment(current.metadata?.comments, reason),
              stale: null,
            },
          };
        },
        { enforceStatusHolds: input.force !== true },
      );
      return result.card;
    });
  }
}

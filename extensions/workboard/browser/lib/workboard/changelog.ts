import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../format-error.ts";
import { normalizeWorkboardChange } from "./change-payload.ts";
import type { WorkboardChangelogView, WorkboardHealthLevel } from "./types.ts";

export type WorkboardChangelogPatch = {
  narrative?: string;
  reviewed?: true;
  confirmHealth?: { level: WorkboardHealthLevel; reason?: string };
};

/**
 * One board's changelog as a view holds it. The Gateway owns the entries; this
 * keeps the last read, and `onChange` tells the view to reread it. One read at
 * a time: refreshes during a read queue one more.
 */
export function createBoardChangelog(options: {
  boardId: () => string;
  limit: number;
  /** The live connection; none while disconnected. */
  client: () => GatewayBrowserClient | null | undefined;
  onChange: () => void;
}) {
  let view: WorkboardChangelogView | undefined;
  let error: string | undefined;
  let stale = false;
  let inFlight = false;
  let disposed = false;
  let lastChange: { epoch: string; cardsRevision?: number } | undefined;
  const settle = () => {
    if (!disposed) {
      options.onChange();
      load();
    }
  };
  const load = () => {
    const client = options.client();
    if (disposed || !client || !stale || inFlight) {
      return;
    }
    inFlight = true;
    stale = false;
    void client
      .request<WorkboardChangelogView>("workboard.changelog.list", {
        boardId: options.boardId(),
        limit: options.limit,
      })
      .then(
        (loaded) => {
          view = loaded;
          error = undefined;
        },
        (failure: unknown) => {
          error = formatUiError(failure);
        },
      )
      .then(() => {
        inFlight = false;
        settle();
      });
  };
  const refresh = () => {
    stale = true;
    load();
  };
  return {
    get view() {
      return view;
    },
    /** The last failed read or write; cleared by the next read that succeeds. */
    get error() {
      return error;
    },
    refresh,
    /**
     * The `plugin.workboard.changed` handler. The payload names no board, but
     * a change that moved no cards (`cardsRevision` unchanged, as for a
     * repeated or sessions-only event) cannot change a changelog.
     */
    onChange(payload: unknown) {
      const change = normalizeWorkboardChange(payload);
      if (
        change &&
        lastChange?.epoch === change.epoch &&
        change.cardsRevision !== undefined &&
        change.cardsRevision === lastChange.cardsRevision
      ) {
        return;
      }
      lastChange = change ?? undefined;
      refresh();
    },
    async update(id: string, patch: WorkboardChangelogPatch): Promise<void> {
      try {
        await options.client()?.request("workboard.changelog.update", { id, ...patch });
        // The change event usually reloads already; this read covers a missed one.
        refresh();
      } catch (failure) {
        error = formatUiError(failure);
        settle();
      }
    },
    dispose() {
      disposed = true;
    },
  };
}

export type BoardChangelog = ReturnType<typeof createBoardChangelog>;

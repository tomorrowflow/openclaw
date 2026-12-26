import type {
  WorkboardNodeFileListResult,
  WorkboardNodeFileSource,
} from "@openclaw/workboard-contract";
import { workboardCardBoardId } from "../../lib/workboard/board-filter.ts";
import type { WorkboardCard } from "../../lib/workboard/types.ts";

/** One spec file as the card shows it: from the live worktree, else from its newest round. */
export type SpecFile = { key: string; path: string; source: WorkboardNodeFileSource };

/** A ticket file `docs/issues/<slug>/NN-<name>.md`; `number` is its NN, the seq its card takes. */
export type SpecTicketFile = SpecFile & { number: number };

export type SpecFiles = { prds: SpecFile[]; tickets: SpecTicketFile[] };

/** What a ticket file written from the to-tickets template says about itself. */
export type SpecTicket = { title?: string; blockedBy?: string; operatorRun: string[] };

const PRD_DIR = "docs/prd/";
const ISSUES_DIR = "docs/issues/";

function ticketNumber(path: string): number | undefined {
  const digits = /^(\d+)-[^/]*\.md$/i.exec(path.slice(path.lastIndexOf("/") + 1))?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** The card's own PRDs and ticket files, each path once; linked cards' files are not the spec's. */
export function specFiles(result: WorkboardNodeFileListResult): SpecFiles {
  const files = new Map<string, SpecFile>();
  const add = (file: SpecFile) => {
    if (!files.has(file.path)) {
      files.set(file.path, file);
    }
  };
  for (const file of result.live?.state === "available" ? result.live.files : []) {
    add({
      key: `live:${file.mtimeMs}:${file.bytes}:${file.path}`,
      path: file.path,
      source: { live: true },
    });
  }
  for (const round of result.committed.state === "available"
    ? result.committed.rounds.toReversed()
    : []) {
    for (const path of round.paths) {
      add({ key: `${round.commit}:${path}`, path, source: { round: round.round } });
    }
  }
  const all = [...files.values()].toSorted((left, right) => left.path.localeCompare(right.path));
  return {
    prds: all.filter((file) => file.path.startsWith(PRD_DIR)),
    tickets: all.flatMap((file) => {
      const number = file.path.startsWith(ISSUES_DIR) ? ticketNumber(file.path) : undefined;
      return number === undefined ? [] : [{ ...file, number }];
    }),
  };
}

const MARKER = String.raw`^\s*(?:[-*]\s+)?(?:\[[ xX]\]\s+)?(?:\*\*)?`;
const TITLE = /^#\s+(?:\d+\s*:\s*)?(.+?)\s*$/m;
const BLOCKED_BY = new RegExp(`${MARKER}Blocked by:(?:\\*\\*)?\\s*(.+?)\\s*$`, "im");
const OPERATOR_RUN = new RegExp(`${MARKER}Operator-run:(?:\\*\\*)?\\s*(.+?)\\s*$`, "gim");

export function parseSpecTicket(markdown: string): SpecTicket {
  const title = TITLE.exec(markdown)?.[1];
  const blockedBy = BLOCKED_BY.exec(markdown)?.[1];
  return {
    ...(title ? { title } : {}),
    ...(blockedBy ? { blockedBy } : {}),
    operatorRun: [...markdown.matchAll(OPERATOR_RUN)].flatMap((match) =>
      match[1] ? [match[1]] : [],
    ),
  };
}

/** The cards drafted from the spec's ticket files by number: same board and release, `seq` = NN. */
export function draftedSpecCards(
  spec: WorkboardCard,
  cards: readonly WorkboardCard[],
): ReadonlyMap<number, WorkboardCard> {
  const drafted = new Map<number, WorkboardCard>();
  if (spec.release === undefined) {
    return drafted;
  }
  const boardId = workboardCardBoardId(spec);
  for (const card of cards) {
    if (
      card.id !== spec.id &&
      card.release === spec.release &&
      card.seq !== undefined &&
      workboardCardBoardId(card) === boardId
    ) {
      drafted.set(card.seq, card);
    }
  }
  return drafted;
}

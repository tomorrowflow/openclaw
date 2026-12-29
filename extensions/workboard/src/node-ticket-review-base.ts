import { COMMIT_ID } from "./node-ticket.js";

/** Runs git in one clone, the host's or a node's, and returns its exit code and stdout. */
export type CloneGit = (args: string[]) => Promise<{ code: number; stdout: string }>;

/**
 * What a round's own changes diff from in one clone. A round that merged its
 * base branch would otherwise show all of the base branch's changes since
 * `from`. `merged` diffs from git's automatic merge of `from` with the newest
 * merged-in parent, which leaves the round's own commits and conflict
 * resolutions; an unresolved conflict there holds markers, so a resolved file
 * shows its resolution. That tree is in no commit, so each clone builds its
 * own. `unmerged` is a merge git could not rebuild, such as on a git older
 * than 2.38, so a diff from `from` also carries the base branch's changes.
 */
export type RoundReviewBase =
  | { kind: "linear"; from: string }
  | { kind: "merged"; from: string; merge: string; tree: string }
  | { kind: "unmerged"; from: string; merge: string };

export async function roundReviewBase(
  git: CloneGit,
  from: string,
  head: string,
): Promise<RoundReviewBase> {
  const merges = await git(["rev-list", "--first-parent", "--merges", `${from}..${head}`]);
  const merge = merges.code === 0 ? merges.stdout.split("\n")[0]?.trim() : undefined;
  if (!merge) {
    return { kind: "linear", from };
  }
  const merged = await git(["rev-parse", "--verify", "--quiet", `${merge}^2`]);
  if (merged.code !== 0) {
    return { kind: "unmerged", from, merge };
  }
  // Exit 1 means the merge had conflicts; the tree is still written.
  const built = await git([
    "merge-tree",
    "--write-tree",
    "--no-messages",
    from,
    merged.stdout.trim(),
  ]);
  const tree = built.code <= 1 ? built.stdout.split("\n")[0]?.trim() : undefined;
  return tree && COMMIT_ID.test(tree)
    ? { kind: "merged", from, merge, tree }
    : { kind: "unmerged", from, merge };
}

export function roundDiffFrom(base: RoundReviewBase): string {
  return base.kind === "merged" ? base.tree : base.from;
}

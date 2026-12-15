import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = path.resolve("scripts/factory-review.sh");
const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function run(reviewBody: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-review-"));
  tmpDirs.push(dir);
  const root = path.join(dir, "repos");
  const origin = path.join(dir, "origin");
  fs.mkdirSync(origin);
  spawnSync("git", ["init", "-q", origin]);
  for (const name of ["glovebox", "lindra"]) {
    const clone = path.join(root, name);
    fs.mkdirSync(clone, { recursive: true });
    spawnSync("git", ["init", "-q", clone]);
    spawnSync("git", ["-C", clone, "remote", "add", "origin", origin]);
  }
  const cards = {
    cards: [
      { id: "g1", pullRequestUrl: "https://github.com/tomorrowflow/glovebox/pull/1" },
      {
        id: "l1",
        metadata: {
          automation: {
            target: {
              worktree: {
                handoff: { pullRequestUrl: "https://github.com/tomorrowflow/lindra/pull/2" },
              },
            },
          },
        },
      },
      { id: "l2", pullRequestUrl: "https://github.com/tomorrowflow/lindra/pull/3" },
      { id: "none" },
    ],
  };
  const cardsFile = path.join(dir, "cards.json");
  fs.writeFileSync(cardsFile, JSON.stringify(cards));
  const review = path.join(dir, "review.sh");
  const record = path.join(dir, "record");
  fs.writeFileSync(
    review,
    `#!/usr/bin/env bash\nrepo="\${@: -1}"\nids=$(jq -r '[.cards[].id]|join(",")')\necho "$(basename "$repo") $ids" >>"${record}"\n${reviewBody}\n`,
  );
  fs.chmodSync(review, 0o755);
  const result = spawnSync("bash", [script], {
    env: {
      ...process.env,
      WORKBOARD_CARDS_CMD: `cat ${cardsFile}`,
      AGENTPLAY_REVIEW_CMD: `${review} --cards - --repo-path`,
      FACTORY_REVIEW_ROOT: root,
      FACTORY_REVIEW_LOG: path.join(dir, "log"),
    },
    encoding: "utf8",
  });
  const lines = fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n") : [];
  return {
    status: result.status,
    lines: lines.toSorted(),
    log: fs.readFileSync(path.join(dir, "log"), "utf8"),
  };
}

describe("factory-review.sh", () => {
  it("reviews each repository's cards against its own clone", () => {
    const { status, lines } = run("exit 0");
    expect(status).toBe(0);
    expect(lines).toEqual(["glovebox g1", "lindra l1,l2"]);
  });

  it("skips a card whose commits are missing and still exits 0", () => {
    const { status, log } = run(
      'if [ "$(basename "$repo")" = lindra ]; then echo "agentplay: card l2 (x/y#3): commit abc is not in clone" >&2; exit 1; fi',
    );
    expect(status).toBe(0);
    expect(log).toContain("agentplay: card l2");
    expect(log).toContain("review ok");
  });

  it("fails the run when every card of a repository was skipped, and still reviews the others", () => {
    const { status, lines, log } = run(
      'if [ "$(basename "$repo")" = lindra ]; then echo "agentplay: card l1 (x/y#2): gh failed" >&2; echo "agentplay: card l2 (x/y#3): gh failed" >&2; exit 1; fi',
    );
    expect(status).toBe(1);
    expect(lines).toEqual(["glovebox g1", "lindra l1,l2"]);
    expect(log).toContain("review failed: tomorrowflow/lindra (all 2 cards skipped)");
    expect(log).not.toContain("review ok");
  });

  it("fails the run when agentplay crashes", () => {
    const { status, log } = run('echo "Traceback: boom" >&2\nexit 1');
    expect(status).toBe(1);
    expect(log).toContain("review failed: tomorrowflow/glovebox");
  });
});

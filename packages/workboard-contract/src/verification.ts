/**
 * The independent verification of a node ticket's imported round: the
 * board's verifier settings, the record a run leaves on the node worktree,
 * and its verdict. The Workboard plugin owns the lifecycle.
 */

/**
 * The board's verifier: a session of `agentId` on `model` (`provider/model`).
 * `fallbacks`, tried in order, start the session when the Gateway refuses
 * `model` (for example while its account is in a rate-limit cooldown) or its
 * run fails before doing any work; the verification records the model that ran.
 * `sampleEvery`, allowed on the `crossVerifier` only, cross-verifies every
 * reworked rung c round and 1 in `sampleEvery` others, chosen by the card id
 * independently of the review sample; without it every rung c round is
 * cross-verified.
 */
export type WorkboardVerifierSettings = {
  agentId: string;
  model: string;
  fallbacks?: string[];
  sampleEvery?: number;
};

/**
 * `pass`: the proof re-ran and nothing broke; `fail`: the verifier found a
 * defect; `error`: the run could not finish (no session, no report block).
 */
export type WorkboardVerificationVerdict = "pass" | "fail" | "error";

/** One finding of a verification: where it is and what is wrong. */
export type WorkboardNodeVerificationFinding = {
  path: string;
  line?: number;
  body: string;
};

/**
 * The current round's verification: an independent session on the board's
 * `verifier` model re-runs the imported round's proof in a detached worktree
 * of `headCommit` on the ticket's node and tries to break the change. A
 * `running` record holds the card's node-ticket slot; a `done` record with
 * `verdict: "pass"` is what an agent's accept at rung b or c needs. A record
 * whose `headCommit` or `round` is not the imported round's is stale and
 * ignored. The next round's import replaces it; `workboard.cards.verify` drops
 * a `done` record so the handoff pass runs a fresh one. The board's
 * `crossVerifier` writes the same record to `crossVerification`.
 */
export type WorkboardNodeVerification =
  | {
      phase: "running";
      round: number;
      headCommit: string;
      startedAt: number;
      sessionKey: string;
      /** The detached verify worktree on the node; removed when the run settles. */
      path: string;
      model?: string;
      /**
       * The configured models tried before `model` on this record, in order:
       * refused at create, or whose run failed before it did any work.
       */
      failedModels?: WorkboardVerificationModelFailure[];
      /** Set on the one run that retries a first run whose reply held no valid report. */
      reportRetry?: true;
    }
  | {
      phase: "done";
      round: number;
      headCommit: string;
      startedAt: number;
      endedAt: number;
      sessionKey?: string;
      model?: string;
      verdict: WorkboardVerificationVerdict;
      summary: string;
      /** Capped; the verifier's comment on the card carries the full list it posted. */
      findings: WorkboardNodeVerificationFinding[];
      /**
       * The verifier's visual read of the round. Shadow data while the visual
       * check is calibrated: card reads leave it out until `visualCheck` is
       * recorded, and it never changes `verdict`.
       */
      visual?: WorkboardNodeVisualRead;
      /** The operator's own visual check of the round; recording it reveals `visual`. */
      visualCheck?: WorkboardNodeVisualCheck;
      /**
       * Set on an `error` when no configured model ran the verification: each
       * was refused or failed before doing any work. Such a round is not
       * decided until `workboard.cards.verify` re-runs it.
       */
      notRun?: true;
      /**
       * Set on an `error` when no valid report block was obtained: the run's
       * reply held none, and so did its one retry, which runs only while the
       * round still waits in review. The round goes to the operator with no
       * verifier proof; the trust KPIs count it as neither verified nor scored.
       */
      reportMissing?: true;
    };

/** A verifier model that never did the verification's work, and why. */
export type WorkboardVerificationModelFailure = { model: string; error: string };

export type WorkboardVisualVerdict = "looks_right" | "problem";

export type WorkboardNodeVisualScreenshot = {
  path: string;
  shows: string;
  verdict: WorkboardVisualVerdict;
};

/**
 * The verifier's look at a UI round's screenshots: those it captured in its
 * verify worktree or the round committed, each with what it shows, and the
 * overall verdict. `not_checked` means the round had no screenshots to look
 * at or the session had no tool that shows an image; it is not an error. The
 * visual check is operator-run, so no visual verdict fails a verification.
 */
export type WorkboardNodeVisualRead = {
  verdict: WorkboardVisualVerdict | "not_checked";
  /** Capped. */
  screenshots: WorkboardNodeVisualScreenshot[];
};

/** The operator's own look at the round's screenshots, recorded with `workboard.cards.visualCheck`. */
export type WorkboardNodeVisualCheck = {
  verdict: WorkboardVisualVerdict;
  note?: string;
  at: number;
};

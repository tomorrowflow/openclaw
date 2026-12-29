/**
 * The deploy's hold on node-ticket starts: while it lasts, no node ticket
 * starts, and a start that would have run queues until it ends. It lives in
 * plugin state, so it outlasts a Gateway restart in the middle of a deploy,
 * and expires at `until` by itself, so a deploy that dies never keeps the
 * board from starting.
 */
export type WorkboardStartHold = { until: number };

type StartHoldState = {
  register(key: string, value: WorkboardStartHold, opts?: { ttlMs?: number }): Promise<unknown>;
  lookup(key: string): Promise<WorkboardStartHold | undefined>;
  delete(key: string): Promise<boolean>;
};

const KEY = "deploy";
const MAX_HOLD_MS = 4 * 60 * 60 * 1000;

export type WorkboardStartHolds = ReturnType<typeof createWorkboardStartHolds>;

export function createWorkboardStartHolds(open: () => StartHoldState) {
  let state: StartHoldState | undefined;
  const opened = () => (state ??= open());
  return {
    async current(now = Date.now()): Promise<WorkboardStartHold | undefined> {
      const hold = await opened().lookup(KEY);
      return hold && hold.until > now ? hold : undefined;
    },
    async hold(until: number, now = Date.now()): Promise<WorkboardStartHold> {
      if (!Number.isSafeInteger(until) || until <= now || until > now + MAX_HOLD_MS) {
        throw new Error("until must be a time in ms within the next 4 hours.");
      }
      const hold = { until };
      await opened().register(KEY, hold, { ttlMs: until - now });
      return hold;
    },
    async release(): Promise<boolean> {
      return await opened().delete(KEY);
    },
  };
}

/** What a start gets while the hold lasts, in UTC like the usage-limit resets. */
export function startHoldRefusal(hold: WorkboardStartHold): string {
  const iso = new Date(hold.until).toISOString();
  return `Starts are on hold while OpenClaw deploys (until ${iso.slice(11, 16)} UTC). The card stays queued and starts when the deploy finishes.`;
}

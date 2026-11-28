import * as api from '@actual-app/api';

import type { RegisterTool } from '#tools/read/shared';

import { classify } from './refusal';

type SyncState = {
  loaded: boolean;
  lastSuccess: string | null;
  lastAttempt: string | null;
  lastAttemptFailed: boolean;
};

const fresh = (): SyncState => ({
  loaded: false,
  lastSuccess: null,
  lastAttempt: null,
  lastAttemptFailed: false,
});

let state = fresh();
let queue: Promise<unknown> = Promise.resolve();
/** The call time bound: a sync still running after it is reported as failed. */
let boundMs = 30_000;

export function resetSyncState() {
  state = fresh();
  queue = Promise.resolve();
}

/** Sets how long a sync may run before `get_sync_status` reports it failed. */
export function setSyncBound(ms: number) {
  boundMs = ms;
}

export function recordSync(ok: boolean) {
  const now = new Date().toISOString();
  state = {
    ...state,
    lastSuccess: ok ? now : state.lastSuccess,
    lastAttempt: now,
    lastAttemptFailed: !ok,
  };
}

/** Marks the budget loaded; its download is the first successful sync. */
export function recordLoaded() {
  state = { ...state, loaded: true };
  recordSync(true);
}

/**
 * Pulls the server's changes. Calls run one at a time, so the schedule and a
 * `sync_budget` tool call never overlap; the outcome is kept for
 * `get_sync_status`. A failure rejects but leaves the last copy in place. A
 * sync that outlasts the call time bound is recorded as failed until it ends.
 */
export function syncNow(): Promise<void> {
  const run = queue.then(async () => {
    const hung = setTimeout(() => recordSync(false), boundMs);
    hung.unref();
    try {
      await api.sync();
      recordSync(true);
    } catch (error) {
      recordSync(false);
      throw error;
    } finally {
      clearTimeout(hung);
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

export function syncStatus() {
  return {
    loaded: state.loaded,
    last_success: state.lastSuccess,
    last_attempt: state.lastAttempt,
    last_attempt_failed: state.lastAttemptFailed,
  };
}

/** Syncs on an interval; a failure is recorded and the schedule goes on. Returns a stop function. */
export function startSyncSchedule(intervalMs: number) {
  const timer = setInterval(() => {
    syncNow().catch(() => undefined);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The stdio schedule (design D2): runs `step` now, then every `intervalMs`.
 * After an `unreachable` or `timeout` failure the next try comes after
 * `retryMs`, doubling up to the interval; a retryable refusal (another
 * process holds the budget) is tried again after `retryMs`; any other
 * failure waits the full interval. Returns a stop function.
 */
export function startRetrySchedule(
  step: () => Promise<unknown>,
  intervalMs: number,
  retryMs = 5_000,
) {
  let delay = retryMs;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const next = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(run, ms);
  };
  async function run() {
    try {
      await step();
      delay = retryMs;
      next(intervalMs);
    } catch (error) {
      const { category, retryable } = classify(error);
      if (category === 'unreachable' || category === 'timeout') {
        next(Math.min(delay, intervalMs));
        delay = Math.min(delay * 2, intervalMs);
      } else {
        delay = retryMs;
        next(retryable ? retryMs : intervalMs);
      }
    }
  }
  next(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export function registerSyncStatusTool(tool: RegisterTool) {
  tool(
    'get_sync_status',
    'Whether the budget is loaded, when this copy last synced successfully, and whether the latest sync attempt failed. A failed sync leaves the last copy in use. Answers while the budget is still loading.',
    {},
    async () => syncStatus(),
  );
}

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
/** Told of every failed sync, so the stdio schedule can try again sooner. */
let onSyncFailed: ((error: unknown) => void) | undefined;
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

/** A load attempt starts (design D2: a load is an attempt as a sync is); `loaded` stays as it is. */
export function recordAttempt() {
  state = {
    ...state,
    lastAttempt: new Date().toISOString(),
    lastAttemptFailed: false,
  };
}

/** The attempt under way failed, or outlasted the call time bound. */
export function recordFailed() {
  state = { ...state, lastAttemptFailed: true };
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
      onSyncFailed?.(error);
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
  let running = false;
  const next = (ms: number) => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  };
  /** Schedules the next try after a failure. */
  const afterFailure = (error: unknown) => {
    const { category, retryable } = classify(error);
    if (category === 'unreachable' || category === 'timeout') {
      next(Math.min(delay, intervalMs));
      delay = Math.min(delay * 2, intervalMs);
    } else {
      delay = retryMs;
      next(retryable ? retryMs : intervalMs);
    }
  };
  async function run() {
    running = true;
    try {
      await step();
      delay = retryMs;
      next(intervalMs);
    } catch (error) {
      afterFailure(error);
    } finally {
      running = false;
    }
  }
  // A failed `sync_budget` call brings the next sync forward too (its own failures are handled above)
  const brought = (error: unknown) => {
    const { category } = classify(error);
    if (!running && (category === 'unreachable' || category === 'timeout')) {
      afterFailure(error);
    }
  };
  onSyncFailed = brought;
  next(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (onSyncFailed === brought) onSyncFailed = undefined;
  };
}

export function registerSyncStatusTool(
  tool: RegisterTool,
  tokenExpiresAt?: string,
) {
  tool(
    'get_sync_status',
    'Whether the budget is loaded, when this copy last synced successfully, and whether the latest sync attempt failed. A failed sync leaves the last copy in use. Answers while the budget is still loading. Called with an API token, it also gives token_expires_at, when that token stops working.',
    {},
    async () => ({
      ...syncStatus(),
      ...(tokenExpiresAt ? { token_expires_at: tokenExpiresAt } : {}),
    }),
  );
}

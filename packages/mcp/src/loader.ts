import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import type { McpConfig } from './config';
import { openBudget } from './connection';
import type { Grant } from './grants';
import { takeInstanceLock } from './instance-lock';
import { assertTokenNotAdmin } from './production-guard';
import { classify, failure, Refusal } from './refusal';
import { createServer } from './server';
import {
  recordAttempt,
  recordFailed,
  recordLoaded,
  setSyncBound,
  startRetrySchedule,
  syncNow,
  syncStatus,
} from './sync';

const LOADING = failure(
  'The budget is still loading. Try again shortly. Nothing changed.',
  undefined,
  true,
);
const SLOW = failure(
  'The budget is still loading: the server has not answered within the time bound. Try again shortly. Nothing changed.',
  'timeout',
  true,
);
const HELD = failure(
  'Another copy of this server is using the budget. Try again later. Nothing changed.',
  'refused',
  true,
);

type StdioConfig = McpConfig & { grant: Grant };

export type StdioDeps = {
  /** Signs in and loads the budget; `openBudget` by default. */
  open?: (config: StdioConfig) => Promise<void>;
  /** The production token check; `assertTokenNotAdmin` by default. */
  guard?: (config: StdioConfig) => Promise<void>;
  exit?: (code: number) => void;
  /** The first retry delay after an unreachable failure, and between instance-lock tries. */
  retryMs?: number;
};

/**
 * The stdio entry (design D1): connects first, then loads the budget in the
 * background once the client is initialized. Until loaded, every tool but
 * `get_sync_status` answers why, changing nothing. A failed load is retried
 * on the sync schedule; only a production token that is not exactly BASIC
 * ends the process. The caller wires shutdown to the returned `stop`.
 */
export async function runStdio(
  config: StdioConfig,
  transport: Transport,
  {
    open = openBudget,
    guard = assertTokenNotAdmin,
    exit = code => process.exit(code),
    retryMs,
  }: StdioDeps = {},
) {
  let gate: Refusal | undefined = LOADING;
  let stopSchedule = () => undefined as void;

  const load = async () => {
    if (config.writes && !takeInstanceLock(config.dataDir)) {
      gate = HELD;
      throw HELD;
    }
    if (gate === HELD) gate = LOADING;
    recordAttempt();
    // A load that outlasts the call time bound is reported failed until it succeeds
    const hung = setTimeout(() => {
      recordFailed();
      if (gate === LOADING) gate = SLOW;
    }, config.toolTimeoutMs);
    hung.unref();
    try {
      if (config.env === 'production') {
        try {
          await guard(config);
        } catch (error) {
          if (classify(error).category !== 'unreachable') {
            // Fixed text: the guard never names the token or the URL
            process.stderr.write(`actual-mcp: ${(error as Error).message}\n`);
            stopSchedule();
            exit(1);
          }
          throw error;
        }
      }
      await open(config);
    } catch (error) {
      recordFailed();
      throw error;
    } finally {
      clearTimeout(hung);
    }
    recordLoaded();
    gate = undefined;
  };

  const step = async () => {
    if (syncStatus().loaded) return syncNow();
    try {
      await load();
    } catch (error) {
      if (gate !== HELD) {
        const { category, retryable } = classify(error);
        gate = failure(
          // Only our own fixed text is shown; an engine message could hold a URL
          `The budget is not loaded: ${error instanceof Refusal ? error.message.replace(/\.$/, '') : 'the load failed'}. Nothing changed.`,
          category,
          retryable,
        );
        process.stderr.write(`actual-mcp: ${gate.message}\n`);
      }
      throw error;
    }
  };

  setSyncBound(config.toolTimeoutMs);
  const server = createServer(config.secrets, {
    auditLog: config.auditLog,
    limits: config.limits,
    grant: () => config.grant,
    timeoutMs: config.toolTimeoutMs,
    notReady: () => gate,
    attach: config.attach,
  });
  // Load only after `initialized`, so engine work never delays the answer to `initialize`
  server.server.oninitialized = () => {
    stopSchedule = startRetrySchedule(step, config.syncIntervalMs, retryMs);
  };
  await server.connect(transport);
  return { server, stop: () => stopSchedule() };
}

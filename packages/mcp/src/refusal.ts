/** Why a call failed, as the model sees it (design D5). */
export type Category =
  | 'unreachable'
  | 'session_expired'
  | 'timeout'
  | 'refused';

/** A refusal whose message (fixed text, never budget data) the model may see. */
export class Refusal extends Error {
  category: Category | undefined = 'refused';
  retryable = false;
}

/** A fixed-text failure with its own category; `undefined` when the cause is unknown. */
export function failure(
  message: string,
  category: Category | undefined,
  retryable: boolean,
) {
  return Object.assign(new Refusal(message), { category, retryable });
}

// The engine's reason slugs (`code`, or `reason` on a PostError), confirmed in categories.test.ts
const UNREACHABLE = new Set(['network-failure', 'internal']);
const EXPIRED = new Set(['token-expired', 'unauthorized']);
const REJECTED = new Set([
  'invalid-password',
  'budget-not-found',
  'forbidden',
  'file-not-found',
  'file-has-reset',
  'file-has-new-key',
  'decrypt-failure',
]);

/**
 * The category of any error a call can end with; an unknown cause has none
 * and is not retryable. `internal` is the engine's name for a 500.
 * shortcut: another 5xx with a non-JSON body reaches us as its body text, so
 * it has no category; read the status in the engine if a proxy's 502 is seen.
 */
export function classify(error: unknown): {
  category?: Category;
  retryable: boolean;
} {
  if (error instanceof Refusal) {
    return { category: error.category, retryable: error.retryable };
  }
  const e = (error ?? {}) as { code?: unknown; reason?: unknown };
  const code = e.code ?? e.reason;
  if (typeof code !== 'string') return { retryable: false };
  if (UNREACHABLE.has(code)) {
    return { category: 'unreachable', retryable: true };
  }
  if (EXPIRED.has(code)) {
    return { category: 'session_expired', retryable: false };
  }
  if (REJECTED.has(code)) {
    return { category: 'refused', retryable: false };
  }
  return { retryable: false };
}

import type { McpConfig } from './config';
import { failure } from './refusal';

const FAIL = 'The production session token could not be validated.';
// Retried by the stdio entry; the hosted entry exits on it as on any failure (design D7)
const UNREACHABLE = () =>
  failure(
    'The production session token could not be validated: the server could not be reached.',
    'unreachable',
    true,
  );

/**
 * Production start check: the token must belong to a user who is not ADMIN.
 * Fails closed with fixed text (never the token or the URL) on any doubt. The
 * sync server's GET /account/validate returns `data.permission`.
 */
export async function assertTokenNotAdmin(
  config: Pick<McpConfig, 'serverUrl' | 'sessionToken'>,
) {
  let permission: unknown;
  let res: Response;
  try {
    res = await fetch(
      new URL('account/validate', config.serverUrl.replace(/\/*$/, '/')),
      {
        headers: { 'x-actual-token': config.sessionToken ?? '' },
        // The token must never follow a redirect; a 3xx is a rejection below
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      },
    );
  } catch {
    throw UNREACHABLE();
  }
  if (res.status >= 500) throw UNREACHABLE();
  try {
    if (!res.ok) throw new Error('rejected');
    permission = (
      (await res.json()) as { data?: { permission?: unknown } } | null
    )?.data?.permission;
  } catch {
    throw new Error(FAIL);
  }
  // Exact match only: no trimming, no case folding. Exactly ADMIN gets its
  // own message; anything else that is not BASIC is "cannot be validated".
  if (permission === 'ADMIN') {
    throw new Error(
      'The production session token belongs to an administrator; refusing to start.',
    );
  }
  if (permission !== 'BASIC') throw new Error(FAIL);
}

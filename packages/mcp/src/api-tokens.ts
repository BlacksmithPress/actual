import { createHash } from 'crypto';

import { z } from 'zod';

import { Closed, createCheckedFile } from './grants';

/** `amcp_` and 32 random bytes in base64url: the only bearer the token check reads. */
export const TOKEN_PATTERN = /^amcp_[A-Za-z0-9_-]{43}$/;

const DAY_MS = 86_400_000;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const tokenFile = (maxDays: number, now: number) =>
  z
    .object({
      version: z.literal(1),
      tokens: z.array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
            client: z.string().regex(/^token:[a-z0-9][a-z0-9-]{0,62}$/),
            expires_at: z
              .string()
              .regex(RFC3339_UTC)
              .refine(t => Number.isFinite(Date.parse(t)))
              .refine(t => Date.parse(t) <= now + maxDays * DAY_MS),
          })
          .strict(),
      ),
    })
    .strict()
    .refine(f => new Set(f.tokens.map(t => t.id)).size === f.tokens.length)
    .refine(f => new Set(f.tokens.map(t => t.sha256)).size === f.tokens.length);

export type TokenEntry = z.infer<
  ReturnType<typeof tokenFile>
>['tokens'][number];

/** Validates a token file (design D3); throws on any violation. */
export function parseTokenFile(
  text: string | Buffer,
  maxDays: number,
  now: number,
): TokenEntry[] {
  return tokenFile(maxDays, now).parse(JSON.parse(String(text))).tokens;
}

/**
 * The hosted entry's API token check (design D2, D4). A bearer that is not
 * `amcp_…` never touches the file. Otherwise the file is checked on every call
 * (root-owned, or `ownerUid`; not writable by group or others; plus the grants
 * reader's checks) and the bearer's SHA-256 looked up. Anything wrong accepts
 * no token, and each new reason goes to `warn` once (never contents).
 */
export function createTokenLookup(
  path: string | undefined,
  warn: (reason: string) => void,
  {
    maxDays = 365,
    ownerUid = 0,
    now = Date.now,
  }: { maxDays?: number; ownerUid?: number; now?: () => number } = {},
) {
  const read = createCheckedFile(
    path,
    'token',
    'ACTUAL_MCP_API_TOKENS_FILE',
    bytes => parseTokenFile(bytes, maxDays, now()),
    stat => {
      if (stat.uid !== ownerUid) {
        throw new Closed('the token file is not owned by root');
      }
      if ((stat.mode & 0o022) !== 0) {
        throw new Closed('the token file is writable by group or others');
      }
    },
  );
  let lastReason: string | undefined;

  return (bearer: string) => {
    if (!TOKEN_PATTERN.test(bearer)) return undefined;
    let entries: TokenEntry[];
    try {
      entries = read().value;
      lastReason = undefined;
    } catch (error) {
      const reason =
        error instanceof Closed ? error.message : 'the token file failed';
      if (reason !== lastReason) {
        lastReason = reason;
        warn(`${reason}; no API token is accepted`);
      }
      return undefined;
    }
    const sha256 = createHash('sha256').update(bearer).digest('hex');
    const entry = entries.find(e => e.sha256 === sha256);
    return entry
      ? { entry, expired: Date.parse(entry.expires_at) <= now() }
      : undefined;
  };
}

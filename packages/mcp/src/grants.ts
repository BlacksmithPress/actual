import { createHash } from 'crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'fs';
import type { Stats } from 'fs';
import { dirname } from 'path';

import { z } from 'zod';

import { DEFAULT_LIMITS } from './limits';
import type { Limits } from './limits';

/** What a connection may do, by area. A deleting tool needs its area's write scope and `delete`; account close and delete need `accounts:delete` instead (independent of `delete`). Locking rows needs `transactions:reconcile`, which `transactions:write` does not imply. */
export const SCOPES = [
  'budget:read',
  'transactions:write',
  'budget:write',
  'structure:write',
  'schedules:write',
  'delete',
  'accounts:delete',
  'transactions:reconcile',
] as const;

export type Scope = (typeof SCOPES)[number];

/** A connection's effective grant. `fingerprint` (hosted only) identifies the grants file it came from. */
export type Grant = {
  scopes: Scope[];
  confirm_destructive: boolean;
  /** Replace the server's row, cell and delete limits for this connection, up to the ceilings. */
  max_rows?: number;
  max_cells?: number;
  max_delete_rows?: number;
  /** Replaces the server's reconcile row limit for this connection, up to its ceiling. */
  max_reconcile_rows?: number;
  /** A row may set `allow_reconciled` to change a reconciled transaction. Off when absent. */
  allow_reconciled?: boolean;
  fingerprint?: string;
};

/** Parses a space-separated scope list, refusing (fixed text) a name that is not a scope. */
export function parseScopes(text: string): Scope[] {
  const names = text.split(/\s+/).filter(Boolean);
  if (!names.every(n => (SCOPES as readonly string[]).includes(n))) {
    throw new Error(`Unknown scope. Scopes are: ${SCOPES.join(' ')}.`);
  }
  return names as Scope[];
}

const limit = (ceiling: number) =>
  z.number().int().positive().max(ceiling).optional();

const rowSchema = (limits: Limits) =>
  z
    .object({
      subject: z
        .string()
        .min(1)
        .refine(s => !s.includes('*')),
      client: z.string().min(1),
      scopes: z.array(z.enum(SCOPES)).min(1),
      confirm_destructive: z.boolean().optional(),
      max_rows: limit(limits.rowsCeiling),
      max_cells: limit(limits.cellsCeiling),
      max_delete_rows: limit(limits.deleteCeiling),
      max_reconcile_rows: limit(limits.reconcileCeiling),
      allow_reconciled: z.boolean().optional(),
    })
    .strict();

const grantsFile = (limits: Limits) =>
  z
    .object({ version: z.literal(1), grants: z.array(rowSchema(limits)) })
    .strict()
    // No pair twice, so a later edit can't silently widen an earlier one.
    .refine(
      f =>
        new Set(f.grants.map(g => JSON.stringify([g.subject, g.client])))
          .size === f.grants.length,
    )
    // Writes go only to named client ids: `*` covers every future client.
    // It stays read-only in every respect, so no write option either.
    .refine(f =>
      f.grants.every(
        g =>
          g.client !== '*' ||
          (g.scopes.every(s => s === 'budget:read') &&
            g.allow_reconciled === undefined),
      ),
    );

export type GrantRow = z.infer<ReturnType<typeof rowSchema>>;

/** Validates a grants file against the server's ceilings (design D3); throws on any violation. */
export function parseGrantsFile(
  text: string | Buffer,
  limits: Limits = DEFAULT_LIMITS,
): GrantRow[] {
  return grantsFile(limits).parse(JSON.parse(String(text))).grants;
}

const FAIL_CLOSED: Grant = {
  scopes: ['budget:read'],
  confirm_destructive: true,
  fingerprint: 'none',
};

function writable(path: string) {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export class Closed extends Error {}

/**
 * Reads a root-managed file the hosted entry re-reads on every call. Every call
 * checks it (no symlink, a regular file, `check`, not in a directory this
 * process can write), reuses the last good read when mtime, size and inode
 * match, and otherwise reads and parses it through one descriptor. Throws
 * `Closed` with a fixed reason (never the file's contents).
 */
export function createCheckedFile<T>(
  path: string | undefined,
  name: string,
  envName: string,
  parse: (bytes: Buffer) => T,
  check: (stat: Stats) => void,
) {
  let last: { stat: Stats; value: T; fingerprint: string } | undefined;
  // An invalid file is not re-read on every request, only once it changes
  let invalid: Stats | undefined;
  const same = (a: Stats, b: Stats) =>
    a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
  return () => {
    if (!path) throw new Closed(`${envName} is not set`);
    let stat: Stats;
    try {
      stat = lstatSync(path);
    } catch {
      throw new Closed(`the ${name} file is missing or unreadable`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Closed(`the ${name} file is a symlink or not a regular file`);
    }
    check(stat);
    // Replacing a file needs only a writable directory.
    if (writable(dirname(path))) {
      throw new Closed(`the ${name} directory is writable`);
    }
    if (last && same(last.stat, stat)) return last;
    if (invalid && same(invalid, stat)) {
      throw new Closed(`the ${name} file is invalid`);
    }
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      throw new Closed(`the ${name} file is missing or unreadable`);
    }
    try {
      const opened = fstatSync(fd);
      if (
        !opened.isFile() ||
        opened.ino !== stat.ino ||
        opened.dev !== stat.dev
      ) {
        throw new Closed(`the ${name} file changed while it was read`);
      }
      const bytes = readFileSync(fd);
      let value: T;
      try {
        value = parse(bytes);
      } catch {
        invalid = opened;
        throw new Closed(`the ${name} file is invalid`);
      }
      last = {
        stat: opened,
        value,
        fingerprint: createHash('sha256')
          .update(bytes)
          .digest('hex')
          .slice(0, 12),
      };
      return last;
    } finally {
      closeSync(fd);
    }
  };
}

/**
 * The hosted entry's grant lookup, through `createCheckedFile`; the grants file
 * must also not be writable by this process. Anything wrong fails closed to
 * `budget:read`, and each new reason goes to `warn` once.
 */
export function createGrantsLookup(
  path: string | undefined,
  warn: (reason: string) => void,
  limits: Limits = DEFAULT_LIMITS,
) {
  const read = createCheckedFile(
    path,
    'grants',
    'ACTUAL_MCP_GRANTS_FILE',
    bytes => parseGrantsFile(bytes, limits),
    () => {
      if (path && writable(path)) {
        throw new Closed('the grants file is writable');
      }
    },
  );
  let lastReason: string | undefined;

  return (subject: string, client: string): Grant => {
    let file: { value: GrantRow[]; fingerprint: string };
    try {
      file = read();
      lastReason = undefined;
    } catch (error) {
      const reason =
        error instanceof Closed ? error.message : 'the grants file failed';
      if (reason !== lastReason) {
        lastReason = reason;
        warn(`${reason}; every connection is read-only`);
      }
      return FAIL_CLOSED;
    }
    const mine = file.value.filter(g => g.subject === subject);
    const match =
      mine.find(g => g.client === client) ?? mine.find(g => g.client === '*');
    return {
      scopes: match?.scopes ?? [],
      confirm_destructive: match?.confirm_destructive ?? true,
      ...(match?.max_rows ? { max_rows: match.max_rows } : {}),
      ...(match?.max_cells ? { max_cells: match.max_cells } : {}),
      ...(match?.max_delete_rows
        ? { max_delete_rows: match.max_delete_rows }
        : {}),
      ...(match?.max_reconcile_rows
        ? { max_reconcile_rows: match.max_reconcile_rows }
        : {}),
      ...(match?.allow_reconciled ? { allow_reconciled: true } : {}),
      fingerprint: file.fingerprint,
    };
  };
}

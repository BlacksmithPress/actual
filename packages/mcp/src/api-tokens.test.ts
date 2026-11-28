import { createHash, randomBytes } from 'crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { createTokenLookup, parseTokenFile } from './api-tokens';
import { createCheckedFile } from './grants';

const UID = process.getuid?.() ?? 0;
const NOW = Date.parse('2026-11-28T00:00:00Z');
const DAY = 86_400_000;

function newToken() {
  return `amcp_${randomBytes(32).toString('base64url')}`;
}

const digest = (token: string) =>
  createHash('sha256').update(token).digest('hex');

const at = (days: number) =>
  new Date(NOW + days * DAY).toISOString().replace(/\.\d+Z$/, 'Z');

function entry(token: string, over: Record<string, unknown> = {}) {
  return {
    id: 'kiro-1',
    sha256: digest(token),
    client: 'token:kiro',
    expires_at: at(90),
    ...over,
  };
}

const text = (tokens: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, tokens, ...extra });

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) {
    chmodSync(join(d, 't'), 0o755);
    rmSync(d, { recursive: true, force: true });
  }
  dirs = [];
});

/** A token file in a read-only directory, as the VPS mounts it. */
function installed(
  body: string,
  { mode = 0o644, lockDir = true }: { mode?: number; lockDir?: boolean } = {},
) {
  const parent = mkdtempSync(join(tmpdir(), 'actual-mcp-tokens-'));
  dirs.push(parent);
  const dir = join(parent, 't');
  mkdirSync(dir);
  const path = join(dir, 'tokens.json');
  writeFileSync(path, body);
  chmodSync(path, mode);
  if (lockDir) chmodSync(dir, 0o555);
  const replace = (next: string) => {
    chmodSync(dir, 0o755);
    writeFileSync(`${path}.new`, next);
    chmodSync(`${path}.new`, 0o644);
    renameSync(`${path}.new`, path);
    chmodSync(dir, 0o555);
  };
  return { dir, path, replace };
}

function lookup(path: string | undefined, ownerUid = UID, maxDays = 365) {
  const warnings: string[] = [];
  const find = createTokenLookup(path, w => warnings.push(w), {
    ownerUid,
    maxDays,
    now: () => NOW,
  });
  return { find, warnings };
}

describe('API tokens come from a token file', () => {
  it('A valid token reads', () => {
    const token = newToken();
    const { path } = installed(text([entry(token)]));
    expect(lookup(path).find(token)).toEqual({
      entry: entry(token),
      expired: false,
    });
  });

  it('An unknown token', () => {
    const { path } = installed(text([entry(newToken())]));
    expect(lookup(path).find(newToken())).toBeUndefined();
  });

  it('A bearer that is not a token never opens the file', () => {
    const { find, warnings } = lookup(join(tmpdir(), 'no-such-dir', 'x'));
    expect(find('amcp_short')).toBeUndefined();
    expect(find('not-a-token')).toBeUndefined();
    expect(warnings).toEqual([]);
  });
});

describe('The token file is re-read and holds only digests', () => {
  it('A revoked token', () => {
    const token = newToken();
    const { path, replace } = installed(text([entry(token)]));
    const { find } = lookup(path);
    expect(find(token)).toBeDefined();
    replace(text([]));
    expect(find(token)).toBeUndefined();
  });

  it('An added token works on the next call', () => {
    const first = newToken();
    const second = newToken();
    const { path, replace } = installed(text([entry(first)]));
    const { find } = lookup(path);
    expect(find(second)).toBeUndefined();
    replace(
      text([entry(first), entry(second, { id: 'kiro-2', client: 'token:b' })]),
    );
    expect(find(second)?.entry.client).toBe('token:b');
  });

  it('An expired token', () => {
    const old = newToken();
    const live = newToken();
    const { path } = installed(
      text([
        entry(old, { id: 'old', expires_at: at(-1) }),
        entry(live, { id: 'live' }),
      ]),
    );
    const { find } = lookup(path);
    expect(find(old)).toEqual({
      entry: expect.objectContaining({ id: 'old' }),
      expired: true,
    });
    expect(find(live)?.expired).toBe(false);
  });
});

describe('The token file schema is strict', () => {
  const token = newToken();
  const expectInvalid = (body: string) => {
    expect(() => parseTokenFile(body, 365, NOW)).toThrow();
    const { path } = installed(body);
    const { find, warnings } = lookup(path);
    expect(find(token)).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/invalid/)]);
  };

  it('A valid file parses', () => {
    expect(parseTokenFile(text([entry(token)]), 365, NOW)).toHaveLength(1);
  });

  it('A duplicate id', () => {
    expectInvalid(text([entry(token), entry(newToken())]));
  });

  it('A duplicate digest', () => {
    expectInvalid(text([entry(token), entry(token, { id: 'kiro-2' })]));
  });

  it('An expiry too far ahead', () => {
    expectInvalid(text([entry(token, { expires_at: at(400) })]));
  });

  it('A lower ceiling makes the file invalid', () => {
    const { path } = installed(text([entry(token, { expires_at: at(200) })]));
    expect(lookup(path, UID, 365).find(token)).toBeDefined();
    expect(lookup(path, UID, 100).find(token)).toBeUndefined();
  });

  it('A client outside the namespace', () => {
    expectInvalid(text([entry(token, { client: 'claude-connector' })]));
  });

  it('Unknown keys, another version, bad ids, digests and times', () => {
    expectInvalid(text([entry(token)], { extra: true }));
    expectInvalid(JSON.stringify({ version: 2, tokens: [entry(token)] }));
    expectInvalid(text([{ ...entry(token), note: 'x' }]));
    expectInvalid(text([entry(token, { id: 'Kiro' })]));
    expectInvalid(
      text([entry(token, { sha256: digest(token).toUpperCase() })]),
    );
    expectInvalid(text([entry(token, { expires_at: '2027-01-01' })]));
    expectInvalid(
      text([entry(token, { expires_at: '2027-01-01T00:00:00+01:00' })]),
    );
    expectInvalid('not json');
  });

  it('Several entries may share a client', () => {
    const next = newToken();
    const { path } = installed(
      text([entry(token), entry(next, { id: 'kiro-2' })]),
    );
    const { find } = lookup(path);
    expect(find(token)?.entry.client).toBe('token:kiro');
    expect(find(next)?.entry.client).toBe('token:kiro');
  });
});

describe('API tokens fail closed', () => {
  const token = newToken();

  it('A missing file', () => {
    const { find, warnings } = lookup(join(tmpdir(), 'no-such-tokens.json'));
    expect(find(token)).toBeUndefined();
    expect(find(token)).toBeUndefined();
    // Once per new reason, without contents.
    expect(warnings).toEqual([expect.stringMatching(/missing/)]);
  });

  it('Not set', () => {
    expect(lookup(undefined).find(token)).toBeUndefined();
  });

  it('Wrong ownership or mode', () => {
    const { path } = installed(text([entry(token)]));
    const other = lookup(path, UID + 1);
    expect(other.find(token)).toBeUndefined();
    expect(other.warnings).toEqual([expect.stringMatching(/owned/)]);

    const loose = installed(text([entry(token)]), { mode: 0o666 });
    const looseLookup = lookup(loose.path);
    expect(looseLookup.find(token)).toBeUndefined();
    expect(looseLookup.warnings).toEqual([expect.stringMatching(/writable/)]);
  });

  it('A writable directory', () => {
    const { path } = installed(text([entry(token)]), { lockDir: false });
    const { find, warnings } = lookup(path);
    expect(find(token)).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/directory is writable/)]);
  });

  it('A symlink', () => {
    const { dir, path } = installed(text([entry(token)]));
    chmodSync(dir, 0o755);
    const link = join(dir, 'link.json');
    symlinkSync(path, link);
    chmodSync(dir, 0o555);
    expect(lookup(link).find(token)).toBeUndefined();
  });

  it('An invalid file is parsed once until it changes', () => {
    const { path, replace } = installed('broken');
    const parse = vi.fn((bytes: Buffer) => parseTokenFile(bytes, 365, NOW));
    const read = createCheckedFile(path, 'token', 'X', parse, () => undefined);
    expect(read).toThrow(/invalid/);
    expect(read).toThrow(/invalid/);
    expect(parse).toHaveBeenCalledTimes(1);
    replace(text([]));
    expect(read().value).toEqual([]);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it('A file fixed after a failure works again', () => {
    const { path, replace } = installed('broken');
    const { find, warnings } = lookup(path);
    expect(find(token)).toBeUndefined();
    replace(text([entry(token)]));
    expect(find(token)).toBeDefined();
    expect(warnings).toHaveLength(1);
  });
});

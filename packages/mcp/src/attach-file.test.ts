import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  attachMaxBytes,
  loadAttachDirs,
  PATH_REFUSED,
  PATHS_OFF,
  readAttachFile,
} from './attach-file';

const PDF = Buffer.from('%PDF-1.7\nsynthetic receipt\n');
const KEY = Buffer.from('-----BEGIN PRIVATE KEY-----\nsecret-key-bytes\n');

let root: string;
let receipts: string;
let outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'actual-attach-')));
  receipts = join(root, 'Receipts');
  outside = join(root, 'outside');
  mkdirSync(receipts);
  mkdirSync(outside);
  writeFileSync(join(receipts, 'a.pdf'), PDF);
  writeFileSync(join(outside, 'b.pdf'), PDF);
});

afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

const MB = 1024 * 1024;
const dirs = () => loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: receipts });
const read = (path: string, max = 10 * MB) =>
  readAttachFile(path, dirs(), max, 5_000);

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

describe('A path is read only inside listed directories', () => {
  it('A listed directory: reads the file and names it by its base name', async () => {
    const file = await read(join(receipts, 'a.pdf'));
    expect(file.name).toBe('a.pdf');
    expect(file.mime).toBe('application/pdf');
    expect(Buffer.from(file.data).equals(PDF)).toBe(true);
    expect(file.resolved).toBe(join(receipts, 'a.pdf'));
  });

  it('Not configured: every path is refused, saying paths are not enabled', async () => {
    for (const value of [undefined, '']) {
      const none = loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: value });
      const text = await refusal(
        readAttachFile(join(receipts, 'a.pdf'), none, 10 * MB, 5_000),
      );
      expect(text).toBe(PATHS_OFF);
      expect(text).toMatch(/not enabled/);
    }
  });

  it('A secret inside the directory is refused as an unsupported type, its content nowhere', async () => {
    writeFileSync(join(receipts, 'key.pdf'), KEY);
    const text = await refusal(read(join(receipts, 'key.pdf')));
    expect(text).toMatch(/not a PDF, JPEG, PNG or WebP/);
    expect(text).not.toContain('secret-key-bytes');
    expect(text).not.toContain(receipts);
  });

  it('refuses a HEIC image and a file over the limit', async () => {
    writeFileSync(
      join(receipts, 'p.heic'),
      Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic')]),
    );
    expect(await refusal(read(join(receipts, 'p.heic')))).toMatch(/HEIC/);
    const big = Buffer.alloc(MB + 1);
    PDF.copy(big);
    writeFileSync(join(receipts, 'big.pdf'), big);
    expect(await refusal(read(join(receipts, 'big.pdf'), MB))).toMatch(
      /larger than 1 MB/,
    );
  });
});

describe('A refused path reveals nothing', () => {
  it('Leaving the directory: each way gets the same refusal', async () => {
    symlinkSync(join(outside, 'b.pdf'), join(receipts, 'link.pdf'));
    linkSync(join(outside, 'b.pdf'), join(receipts, 'hard.pdf'));
    mkdirSync(`${receipts}2`);
    writeFileSync(join(`${receipts}2`, 'c.pdf'), PDF);
    mkdirSync(join(receipts, 'sub'));
    spawnSync('mkfifo', [join(receipts, 'pipe.pdf')]);
    const paths = [
      join(outside, 'b.pdf'),
      `${receipts}/../outside/b.pdf`,
      join(receipts, 'link.pdf'),
      join(receipts, 'hard.pdf'),
      join(`${receipts}2`, 'c.pdf'),
      join(receipts, 'missing.pdf'),
      join(receipts, 'sub'),
      join(receipts, 'pipe.pdf'),
      'Receipts/a.pdf',
      '~/a.pdf',
      receipts,
    ];
    for (const path of paths) {
      const text = await refusal(read(path));
      expect(text, path).toBe(PATH_REFUSED);
      expect(text).not.toContain(root);
    }
  });

  it('An unreadable file gets the same refusal', async () => {
    writeFileSync(join(receipts, 'locked.pdf'), PDF);
    chmodSync(join(receipts, 'locked.pdf'), 0o000);
    expect(await refusal(read(join(receipts, 'locked.pdf')))).toBe(
      PATH_REFUSED,
    );
  });

  it('A listed folder that became too broad admits nothing', async () => {
    const listed = dirs();
    rmSync(receipts, { recursive: true });
    symlinkSync('/', receipts);
    // Inside "/" it would be read (and refused only as text); it must not be
    const hosts = realpathSync('/etc/hosts');
    expect(await refusal(readAttachFile(hosts, listed, MB, 5_000))).toBe(
      PATH_REFUSED,
    );
  });
});

describe('Listed attach directories are checked', () => {
  const expectStartFails = (value: string) =>
    expect(() => loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: value })).toThrow(
      /^ACTUAL_MCP_ATTACH_DIRS /,
    );

  it('Too broad a directory: root, home, an ancestor of home, home in another case', () => {
    expectStartFails('/');
    expectStartFails(homedir());
    expectStartFails(dirname(homedir()));
    if (process.platform === 'darwin') {
      expectStartFails(homedir().toUpperCase());
    }
  });

  it('A folder that cannot be opened, or a relative one', () => {
    expectStartFails(join(root, 'missing'));
    expectStartFails('Receipts');
    writeFileSync(join(root, 'file'), 'x');
    expectStartFails(join(root, 'file'));
    chmodSync(receipts, 0o000);
    try {
      expectStartFails(receipts);
    } finally {
      chmodSync(receipts, 0o700);
    }
  });

  it('accepts several folders separated by the path delimiter', () => {
    const both = loadAttachDirs({
      ACTUAL_MCP_ATTACH_DIRS: `${receipts}:${outside}`,
    });
    expect(both.map(d => d.given)).toEqual([receipts, outside]);
  });
});

describe('The attach size limit is a setting', () => {
  it('defaults to 10 MB; accepts 1 to 25; stops on anything else', () => {
    expect(attachMaxBytes({})).toBe(10 * MB);
    expect(attachMaxBytes({ ACTUAL_MCP_ATTACH_MAX_MB: '25' })).toBe(25 * MB);
    for (const bad of ['0', '26', '1.5', 'ten', '']) {
      expect(() => attachMaxBytes({ ACTUAL_MCP_ATTACH_MAX_MB: bad })).toThrow(
        /^ACTUAL_MCP_ATTACH_MAX_MB /,
      );
    }
  });
});

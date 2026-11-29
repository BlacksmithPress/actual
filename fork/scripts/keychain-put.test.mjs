// Run from the repo root: `node --test fork/scripts/*.test.mjs`.
//
// Test names are the scenarios of openspec/changes/mcp-api-tokens
// `production-identities`. `security`, `pbpaste` and `pbcopy` are always
// fakes: nothing here touches a Keychain or the clipboard. Not yet tried
// against the real `security -i` (tasks.md 5.3).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
// oxlint-disable-next-line actual/no-extraneous-dependencies -- node:test is a builtin that exists only with the node: prefix, so Module.builtinModules omits it
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULTS } from './keychain-put.mjs';

const HELPER = fileURLToPath(new URL('./keychain-put.mjs', import.meta.url));
// Every character the helper accepts, at a given length
const tokenOf = length =>
  'ops_SENTINEL+/=_.-'.padEnd(length, 'aZ09').slice(0, length);

const roots = [];
after(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

// Each fake records its arguments, stdin and environment. The Keychain and the
// clipboard are two files in the test's own folder.
const FAKE = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const name = path.basename(__filename);
const s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
const args = process.argv.slice(2);
const input = name === 'pbpaste' ? '' : fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(dir, name + '.calls'), JSON.stringify({ args, input, env: process.env }) + '\\n');
const clipboard = path.join(dir, 'clipboard');
const item = path.join(dir, 'item');
if (name === 'pbpaste') {
  if (s.pasteExit) process.exit(s.pasteExit);
  process.stdout.write(fs.readFileSync(clipboard));
}
if (name === 'pbcopy') {
  if (s.copyExit) process.exit(s.copyExit);
  fs.writeFileSync(clipboard, input);
}
if (name === 'security') {
  // security -i quotes the line it could not run, value included
  process.stderr.write('security-noise ' + input);
  if (args[0] === '-i') {
    const value = / -w (\\S+) /.exec(input)[1];
    if (!s.addExit) fs.writeFileSync(item, value.slice(0, s.keep));
    process.exitCode = s.addExit;
  } else if (fs.existsSync(item)) {
    process.stdout.write(fs.readFileSync(item, 'utf8') + '\\n');
  } else {
    process.exitCode = 44;
  }
}
`;

function setup({ clipboard = tokenOf(900), ...settings } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'keychain-put-'));
  roots.push(dir);
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify({ addExit: 0, ...settings }),
  );
  writeFileSync(join(dir, 'clipboard'), clipboard);
  const commands = {};
  for (const name of ['security', 'pbpaste', 'pbcopy']) {
    commands[name] = join(dir, name);
    writeFileSync(commands[name], `#!${process.execPath}\n${FAKE}`);
    chmodSync(commands[name], 0o755);
  }
  writeFileSync(
    join(dir, 'driver.mjs'),
    `import { put } from ${JSON.stringify(pathToFileURL(HELPER).href)};
process.exitCode = put(process.argv.slice(2), ${JSON.stringify(commands)});
`,
  );
  return { dir, clipboard };
}

const NAMES = ['--service', 'svc', '--account', 'acct'];

function run({ dir }, { args = NAMES, env = {} } = {}) {
  return spawnSync(process.execPath, [join(dir, 'driver.mjs'), ...args], {
    env: { PATH: process.env.PATH, HOME: dir, ...env },
    encoding: 'utf8',
  });
}

function calls({ dir }, name) {
  const path = join(dir, `${name}.calls`);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
}

const read = ({ dir }, name) => readFileSync(join(dir, name), 'utf8');

function assertNoValue({ stdout, stderr }) {
  assert.ok(
    !`${stdout}${stderr}`.includes('SENTINEL'),
    'the value was printed',
  );
}

void test('A long token is stored whole', () => {
  for (const length of [900, 2000, 3800]) {
    // A trailing newline from copying is not part of the token
    const token = tokenOf(length);
    const fake = setup({ clipboard: `${token}\n` });
    const result = run(fake);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read(fake, 'item'), token);
    assert.equal(read(fake, 'clipboard'), '');
    assert.equal(
      result.stdout,
      `keychain-put: clipboard token length: ${length}\n` +
        `keychain-put: stored length: ${length}\n` +
        'keychain-put: OK: Keychain item svc (account acct) holds the token; the clipboard was cleared\n',
    );
    assert.equal(result.stderr, '');
    assertNoValue(result);

    const keychain = join(
      userInfo().homedir,
      'Library/Keychains/login.keychain-db',
    );
    const [add, back] = calls(fake, 'security');
    // Only stdin carries the value; -U replaces an item, which is rotation
    assert.deepEqual(add.args, ['-i']);
    assert.equal(
      add.input,
      `add-generic-password -U -s svc -a acct -w ${token} ${keychain}\n`,
    );
    assert.deepEqual(back.args, [
      'find-generic-password',
      ...['-s', 'svc', '-a', 'acct', '-w'],
      keychain,
    ]);
    for (const name of ['security', 'pbpaste', 'pbcopy']) {
      for (const { args, env } of calls(fake, name)) {
        assert.ok(!args.join(' ').includes('SENTINEL'));
        assert.deepEqual(
          Object.keys(env)
            .filter(key => key !== '__CF_USER_TEXT_ENCODING')
            .sort(),
          ['HOME', 'PATH'],
        );
      }
    }
    // The helper writes no file of its own
    assert.deepEqual(
      readdirSync(fake.dir)
        .filter(file => !file.endsWith('.calls'))
        .sort(),
      [
        ...['clipboard', 'driver.mjs', 'item', 'pbcopy', 'pbpaste'],
        ...['security', 'settings.json'],
      ],
    );
  }
});

void test('A token the helper cannot send whole is refused', () => {
  const token = tokenOf(100);
  const long = 'n'.repeat(200);
  const cases = [
    { clipboard: tokenOf(3801) },
    { clipboard: '' },
    { clipboard: `${token} more` },
    // A second line would run as a command of its own
    { clipboard: `${token}\ndelete-keychain` },
    ...['"', "'", '\\', ';', '$', 'é', '\u0000'].map(character => ({
      clipboard: `${token}${character}`,
    })),
    // The token fits, but the whole line would not
    {
      clipboard: tokenOf(3800),
      args: ['--service', long, '--account', long],
    },
  ];
  for (const { clipboard, args } of cases) {
    const fake = setup({ clipboard });
    const result = run(fake, { args });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(
      result.stderr,
      /^keychain-put: FAIL: .*nothing was stored and the clipboard was cleared\n$/,
    );
    assertNoValue(result);
    assert.equal(calls(fake, 'security').length, 0);
    assert.equal(read(fake, 'clipboard'), '');
  }
});

void test('The stored value differs from the clipboard', () => {
  // What a prompted `-w` did: only 128 characters kept
  for (const settings of [{ keep: 128 }, { addExit: 1 }]) {
    const fake = setup(settings);
    const result = run(fake);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^keychain-put: FAIL: [^\n]*\n$/);
    assert.ok(!result.stdout.includes('OK'));
    assertNoValue(result);
    assert.equal(read(fake, 'clipboard'), '');
  }
});

void test('The clipboard cannot be read', () => {
  const fake = setup({ pasteExit: 1 });
  const result = run(fake);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /FAIL: could not read the clipboard/);
  assert.equal(calls(fake, 'security').length, 0);
  assert.equal(read(fake, 'clipboard'), '');
});

void test('The clipboard cannot be cleared', () => {
  // After a stored token and after a refused one
  for (const clipboard of [tokenOf(900), 'not a token SENTINEL']) {
    const result = run(setup({ clipboard, copyExit: 1 }));
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(
      result.stderr,
      'keychain-put: FAIL: the clipboard could not be cleared; clear it yourself\n',
    );
    assertNoValue(result);
  }
});

void test('The helper takes only names as arguments', () => {
  for (const args of [
    [],
    ['--account', 'acct'],
    ['--service', 'svc'],
    [...NAMES, 'extra'],
    [...NAMES, '--token', 'x'],
    ['--service', 'two words'],
    ['--service', '-U'],
    ['--service=-U'],
    ['--service', 'svc', '--account', 'a;b'],
    ['--service', 'svc', '--account'],
  ]) {
    const fake = setup();
    const result = run(fake, { args });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^keychain-put: FAIL: usage: [^\n]*\n$/);
    assert.equal(calls(fake, 'pbpaste').length, 0);
    assert.equal(calls(fake, 'security').length, 0);
  }
});

// spawnSync's debug log prints the input, which is the token
void test('Node debugging or options are set, for the Keychain helper', () => {
  for (const [name, value] of [
    ['NODE_DEBUG', 'child_process'],
    ['NODE_OPTIONS', '--no-warnings'],
  ]) {
    const fake = setup();
    const result = run(fake, { env: { [name]: value } });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, `keychain-put: FAIL: unset ${name} first\n`);
    assertNoValue(result);
    assert.equal(calls(fake, 'pbpaste').length, 0);
  }
});

void test('The real commands are the macOS ones', () => {
  assert.deepEqual(DEFAULTS, {
    security: '/usr/bin/security',
    pbpaste: '/usr/bin/pbpaste',
    pbcopy: '/usr/bin/pbcopy',
  });
});

// No arguments, so no command is reached
void test('The helper runs when started through a symlink', () => {
  const link = join(setup().dir, 'link.mjs');
  symlinkSync(HELPER, link);
  const result = spawnSync(process.execPath, [link], {
    env: {},
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^keychain-put: FAIL: usage: /);
});

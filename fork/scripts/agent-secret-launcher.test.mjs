// Run from the repo root: `node --test fork/scripts/*.test.mjs`.
//
// Test names are the scenarios of openspec/changes/mcp-api-tokens
// `production-identities`. `security` and `op` are always fakes: nothing here
// reads a Keychain or reaches 1Password.
//
// Not yet checked against a real CLI (tasks.md 5.3): the fake `op` prints the
// shape this launcher assumes from the 1Password docs for 2.42.0,
// `[{"name":…,"value":…,"concealed":…}]`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
// oxlint-disable-next-line actual/no-extraneous-dependencies -- node:test is a builtin that exists only with the node: prefix, so Module.builtinModules omits it
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULTS } from './agent-secret-launcher.mjs';

const LAUNCHER = fileURLToPath(
  new URL('./agent-secret-launcher.mjs', import.meta.url),
);
const TOKEN = 'ops_SENTINEL_service_account_token';
const SECRET = 'amcp_SENTINEL_api_token';
const OTHER = 'SENTINEL_other_variable';
const ENTRIES = [
  { name: 'ACTUAL_MCP_TOKEN', value: SECRET, concealed: true },
  { name: 'OTHER_VARIABLE', value: OTHER, concealed: true },
];

const roots = [];
after(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fake helper records how it was called, makes noise on stderr, then does
// what its settings file says.
function fakeHelper(path, settings) {
  writeFileSync(`${path}.json`, JSON.stringify(settings));
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require('node:fs');
const s = JSON.parse(fs.readFileSync(__filename + '.json', 'utf8'));
fs.appendFileSync(__filename + '.calls', JSON.stringify({ args: process.argv.slice(2), env: process.env }) + '\\n');
process.stderr.write(s.noise);
if (s.hang) {
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(s.stdout);
  process.exitCode = s.exit;
}
`,
  );
  chmodSync(path, 0o755);
}

function calls(path) {
  if (!existsSync(`${path}.calls`)) return [];
  return readFileSync(`${path}.calls`, 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
}

// The program records its environment and arguments, then acts as told
const PROGRAM = `
const fs = require('node:fs');
const [record, mode] = process.argv.slice(1);
fs.writeFileSync(record, JSON.stringify({ args: process.argv.slice(1), env: process.env }));
if (mode === 'echo') {
  process.stderr.write('program-stderr');
  process.stdin.pipe(process.stdout);
} else if (mode === 'wait') {
  setInterval(() => {}, 1000);
  process.stdout.write('ready');
} else {
  process.exitCode = Number(mode ?? 0);
}
`;

function setup({ security = {}, op = {}, missing } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'launcher-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const cwd = join(root, 'cwd');
  mkdirSync(bin);
  mkdirSync(cwd);
  const paths = {
    root,
    cwd,
    security: join(bin, 'security'),
    op: join(bin, 'op'),
    record: join(root, 'program.json'),
    driver: join(root, 'driver.mjs'),
  };
  fakeHelper(paths.security, {
    stdout: `${TOKEN}\n`,
    exit: 0,
    noise: `security-noise ${TOKEN}`,
    ...security,
  });
  fakeHelper(paths.op, {
    stdout: JSON.stringify(ENTRIES),
    exit: 0,
    noise: `op-noise ${SECRET}`,
    ...op,
  });
  if (missing) rmSync(paths[missing]);
  return paths;
}

function argsFor(paths, { variable = 'ACTUAL_MCP_TOKEN', mode, program } = {}) {
  return [
    ...['--keychain-service', 'svc', '--keychain-account', 'acct'],
    ...['--environment', 'Paperwork', '--secret', variable],
    '--',
    ...(program ?? [
      process.execPath,
      '-e',
      PROGRAM,
      paths.record,
      ...(mode === undefined ? [] : [mode]),
    ]),
  ];
}

// Runs the module's exported function in a process of its own, with the fakes
function start(paths, { args, env = {}, timeoutMs = 10_000, ...rest } = {}) {
  writeFileSync(
    paths.driver,
    `import { launch } from ${JSON.stringify(pathToFileURL(LAUNCHER).href)};
process.exitCode = await launch(process.argv.slice(2), ${JSON.stringify({
      security: paths.security,
      op: paths.op,
      timeoutMs,
    })});
`,
  );
  const child = spawn(
    process.execPath,
    [paths.driver, ...(args ?? argsFor(paths, rest))],
    {
      cwd: paths.cwd,
      env: { PATH: process.env.PATH, HOME: paths.root, ...env },
    },
  );
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) {
    child[name].setEncoding('utf8').on('data', data => (out[name] += data));
  }
  const done = new Promise(resolve => {
    child.on('close', (code, signal) => resolve({ code, signal, ...out }));
  });
  return { child, done, out };
}

async function run(paths, { input, ...options } = {}) {
  const { child, done } = start(paths, options);
  child.stdin.end(input);
  return done;
}

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await sleep(20);
  }
  assert.fail('timed out waiting');
}

const programRun = paths => JSON.parse(readFileSync(paths.record, 'utf8'));

function assertNoSecrets({ stdout, stderr }) {
  for (const secret of [TOKEN, SECRET, OTHER]) {
    assert.ok(!stdout.includes(secret), 'secret on stdout');
    assert.ok(!stderr.includes(secret), 'secret on stderr');
  }
}

// The program was not started, one fixed line, non-zero, nothing secret
async function assertFailsClosed(paths, message, options) {
  const result = await run(paths, {
    env: { ACTUAL_MCP_TOKEN: 'inherited-value' },
    ...options,
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `agent-secret-launcher: ${message}\n`);
  assert.ok(!existsSync(paths.record), 'the program was started');
}

void test('The launcher starts the program with the named secret', async () => {
  const paths = setup();
  const result = await run(paths, { mode: 'echo', input: 'from-stdin' });
  assert.deepEqual(
    [result.code, result.stdout, result.stderr],
    [0, 'from-stdin', 'program-stderr'],
  );
  const { env } = programRun(paths);
  assert.equal(env.ACTUAL_MCP_TOKEN, SECRET);
  assert.ok(!Object.values(env).includes(OTHER));
  assert.ok(!('OTHER_VARIABLE' in env));

  const [security] = calls(paths.security);
  assert.deepEqual(security.args, [
    'find-generic-password',
    ...['-s', 'svc', '-a', 'acct', '-w'],
    // The account's real home, whatever HOME says
    join(userInfo().homedir, 'Library/Keychains/login.keychain-db'),
  ]);
  assert.equal(calls(paths.op).length, 1);
  assert.deepEqual(calls(paths.op)[0].args, [
    ...['environment', 'secret', 'list', 'Paperwork'],
    ...['--reveal', '--format', 'json', '--cache=false'],
  ]);
});

void test('The named secret replaces an inherited value', async () => {
  const paths = setup();
  const result = await run(paths, {
    env: { ACTUAL_MCP_TOKEN: 'secret://actual/token' },
  });
  assert.equal(result.code, 0);
  assert.equal(programRun(paths).env.ACTUAL_MCP_TOKEN, SECRET);
});

void test('Another program, another secret', async () => {
  const paths = setup();
  const result = await run(paths, {
    args: [
      ...['--keychain-service', 'other-svc', '--keychain-account', 'other'],
      ...['--environment', 'Elsewhere', '--secret', 'OTHER_VARIABLE'],
      ...[
        '--',
        '/bin/sh',
        '-c',
        'printf %s "$OTHER_VARIABLE" > "$0"',
        paths.record,
      ],
    ],
  });
  assert.equal(result.code, 0);
  assert.equal(readFileSync(paths.record, 'utf8'), OTHER);
  assert.equal(calls(paths.security)[0].args[2], 'other-svc');
  assert.equal(calls(paths.op)[0].args[3], 'Elsewhere');
});

void test('The program exits', async () => {
  for (const code of [0, 7]) {
    const result = await run(setup(), { mode: String(code) });
    assert.equal(result.code, code);
  }
});

void test('The program ends by a signal', async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const paths = setup();
    const { child, done, out } = start(paths, { mode: 'wait' });
    await until(() => out.stdout === 'ready');
    // Only the launcher is signalled: the program ends because it was passed on
    child.kill(signal);
    const result = await done;
    assert.equal(result.code, 128 + constants.signals[signal]);
  }
});

void test('A signal before the program starts', async () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    for (const helper of ['security', 'op']) {
      const paths = setup({ [helper]: { hang: true } });
      const { child, done } = start(paths, { timeoutMs: 20_000 });
      await until(() => calls(paths[helper]).length === 1);
      child.kill(signal);
      const result = await done;
      assert.equal(result.code, 128 + constants.signals[signal]);
      assert.ok(!existsSync(paths.record), 'the program was started');
      assertNoSecrets(result);
    }
  }
});

void test('No secret in arguments or output', async () => {
  for (const options of [{}, { op: { exit: 1 } }, { security: { exit: 44 } }]) {
    const paths = setup(options);
    const result = await run(paths);
    assertNoSecrets(result);
    assert.equal(result.stdout, '');
    assert.equal(calls(paths.security).length, 1);
    const argLists = [
      ...calls(paths.security),
      ...calls(paths.op),
      ...(existsSync(paths.record) ? [programRun(paths)] : []),
    ].map(call => call.args.join(' '));
    for (const secret of [TOKEN, SECRET, OTHER]) {
      assert.ok(argLists.every(args => !args.includes(secret)));
    }
    // The working directory and HOME hold only what the test itself wrote
    assert.deepEqual(readdirSync(paths.cwd), []);
    assert.deepEqual(
      readdirSync(paths.root)
        .filter(name => name !== 'program.json')
        .sort(),
      ['bin', 'cwd', 'driver.mjs'],
    );
  }
});

void test('The program inherits no service account token', async () => {
  const paths = setup();
  await run(paths, {
    env: { OP_SERVICE_ACCOUNT_TOKEN: 'inherited', OP_ACCOUNT: 'inherited' },
  });
  const { env } = programRun(paths);
  assert.deepEqual(
    Object.keys(env).filter(name => name.startsWith('OP_')),
    [],
  );
  assert.ok(!Object.values(env).includes(TOKEN));
});

void test('The helpers ignore inherited 1Password settings', async () => {
  const paths = setup();
  const result = await run(paths, {
    env: {
      OP_CONNECT_HOST: 'http://attacker.invalid',
      OP_CONNECT_TOKEN: 'inherited',
      OP_DEBUG: 'true',
      OP_SERVICE_ACCOUNT_TOKEN: 'inherited',
      UNRELATED: 'inherited',
    },
  });
  // macOS adds this one to every process
  const seen = ({ env }) =>
    Object.keys(env)
      .filter(name => name !== '__CF_USER_TEXT_ENCODING')
      .sort();
  assert.deepEqual(seen(calls(paths.security)[0]), ['HOME', 'PATH']);
  assert.deepEqual(seen(calls(paths.op)[0]), [
    'HOME',
    'OP_SERVICE_ACCOUNT_TOKEN',
    'PATH',
  ]);
  assert.equal(calls(paths.op)[0].env.OP_SERVICE_ACCOUNT_TOKEN, TOKEN);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

void test('Missing Keychain item', async () => {
  const message = 'could not read Keychain item svc (account acct)';
  const paths = setup({ security: { exit: 44, stdout: '' } });
  await assertFailsClosed(paths, `${message}: exit 44`);
  assert.equal(calls(paths.op).length, 0);
  // An item that reads as empty is no better
  await assertFailsClosed(
    setup({ security: { stdout: '\n' } }),
    `${message}: exit 0`,
  );
});

void test('The 1Password CLI is missing', async () => {
  await assertFailsClosed(
    setup({ missing: 'op' }),
    'could not run the 1Password CLI',
  );
});

void test('Refused service account', async () => {
  const paths = setup({ op: { exit: 6 } });
  await assertFailsClosed(
    paths,
    'could not read Environment Paperwork: 1Password CLI exit 6',
  );
  assert.equal(calls(paths.op).length, 1);
});

void test('A helper hangs', async () => {
  await assertFailsClosed(
    setup({ security: { hang: true } }),
    'timed out reading Keychain item svc (account acct)',
    { timeoutMs: 3000 },
  );
  await assertFailsClosed(
    setup({ op: { hang: true } }),
    'timed out reading Environment Paperwork',
    { timeoutMs: 3000 },
  );
});

void test('Output that does not parse', async () => {
  const outputs = [
    `[{"name":"ACTUAL_MCP_TOKEN","value":"${SECRET}"`,
    SECRET,
    JSON.stringify({ secrets: ENTRIES }),
    JSON.stringify([null, ...ENTRIES]),
    JSON.stringify([{ Name: 'ACTUAL_MCP_TOKEN', Value: SECRET }]),
    JSON.stringify([{ name: 'ACTUAL_MCP_TOKEN', value: [SECRET] }]),
  ];
  for (const stdout of outputs) {
    await assertFailsClosed(
      setup({ op: { stdout } }),
      'could not read the output of the 1Password CLI',
    );
  }
  // A value the system refuses: Node's own error would quote it
  await assertFailsClosed(
    setup({
      op: {
        stdout: JSON.stringify([
          { name: 'ACTUAL_MCP_TOKEN', value: `${SECRET}\u0000` },
        ]),
      },
    }),
    'could not start the program',
  );
});

void test('Missing secret', async () => {
  for (const entries of [
    [],
    [ENTRIES[1]],
    [{ name: 'ACTUAL_MCP_TOKEN', value: '' }],
    [{ name: 'ACTUAL_MCP_TOKEN' }],
  ]) {
    await assertFailsClosed(
      setup({ op: { stdout: JSON.stringify(entries) } }),
      'variable ACTUAL_MCP_TOKEN is missing or empty in Environment Paperwork',
    );
  }
});

void test('Two entries with one name', async () => {
  await assertFailsClosed(
    setup({ op: { stdout: JSON.stringify([...ENTRIES, ENTRIES[0]]) } }),
    'could not read the output of the 1Password CLI',
  );
});

void test('A program that cannot be started', async () => {
  const paths = setup();
  await assertFailsClosed(paths, 'could not start the program', {
    program: [join(paths.root, 'nothing')],
  });
});

void test('Wrong arguments', async () => {
  const good = argsFor(setup());
  const bad = [
    [],
    good.slice(0, good.indexOf('--')),
    good.slice(0, good.indexOf('--') + 1),
    good.slice(2),
    ['--unknown', 'x', ...good],
    good.with(1, '--keychain-account'),
    good.with(5, '--help'),
    good.with(7, 'NOT A NAME'),
    good.with(7, 'OP_SERVICE_ACCOUNT_TOKEN'),
    // An object ignores this key: the program would start without the secret
    good.with(7, '__proto__'),
  ];
  for (const args of bad) {
    const paths = setup();
    const result = await run(paths, { args });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^agent-secret-launcher: usage: .*\n$/);
    assert.equal(calls(paths.security).length, 0);
    assert.equal(calls(paths.op).length, 0);
  }
});

// Node's child_process debug log prints each child's whole environment, and
// NODE_OPTIONS can load code or open a debugger in the launcher and the program
void test('Node debugging or options are set', async () => {
  for (const [name, value] of [
    ['NODE_DEBUG', 'child_process'],
    ['NODE_OPTIONS', '--no-warnings'],
  ]) {
    const paths = setup();
    await assertFailsClosed(paths, `unset ${name} first`, {
      env: { [name]: value },
    });
    assert.equal(calls(paths.security).length, 0);
  }
});

void test('The real helpers are the system Keychain command and op, for 30 seconds', () => {
  assert.deepEqual(DEFAULTS, {
    security: '/usr/bin/security',
    op: 'op',
    timeoutMs: 30_000,
  });
});

// No arguments, so neither helper is reached
void test('The script runs when started through a symlink', async () => {
  const paths = setup();
  const link = join(paths.root, 'link.mjs');
  symlinkSync(LAUNCHER, link);
  const child = spawn(process.execPath, [link], { env: {} });
  let stderr = '';
  child.stderr.on('data', data => (stderr += data));
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 1);
  assert.match(stderr, /^agent-secret-launcher: usage: /);
});

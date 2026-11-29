#!/usr/bin/env node
// Fork-only (sc-5960): stores the service account token on the clipboard in a
// login Keychain item for agent-secret-launcher, without the token being on a
// command line, in shell history or on screen, and without the getpass()
// prompt of `security ... -w`, which keeps only 128 characters.
// Design: openspec/changes/mcp-api-tokens Decision 14.
//
//   node keychain-put.mjs --service <name> [--account <name>]
//
// It sends `add-generic-password -U` (-U replaces an item, so the same command
// rotates it) to `security -i` on stdin, reads the item back, compares, and
// prints only lengths. Once its arguments are accepted it clears the clipboard,
// whether it stored the token, refused it or failed. Never print the value, a
// command's output or an error's text.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULTS = {
  security: '/usr/bin/security',
  pbpaste: '/usr/bin/pbpaste',
  pbcopy: '/usr/bin/pbcopy',
};

const MAX_TOKEN = 3800;
// `security -i` reads a line into a buffer of about 4,096 bytes and runs what
// is left over as another command
const MAX_LINE = 4000;
// No space, quote or backslash: nothing `security -i` would read as syntax
const TOKEN = /^[A-Za-z0-9+/=_.-]+$/;
const NAME = /^[A-Za-z0-9._@][A-Za-z0-9._@-]*$/;
const USAGE = 'usage: keychain-put --service <name> [--account <name>]';

class Failure extends Error {}

function readNames(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { service: { type: 'string' }, account: { type: 'string' } },
    }));
  } catch {
    throw new Failure(USAGE);
  }
  const { service, account = userInfo().username } = values;
  if (![service, account].every(name => NAME.test(name ?? ''))) {
    throw new Failure(USAGE);
  }
  return { service, account };
}

function store(argv, { security, pbpaste, pbcopy }) {
  // Node's child_process debug log prints spawnSync's input, which is the token
  for (const name of ['NODE_DEBUG', 'NODE_OPTIONS']) {
    if (process.env[name]) throw new Failure(`unset ${name} first`);
  }
  const { service, account } = readNames(argv);
  const home = userInfo().homedir;
  const keychain = join(home, 'Library/Keychains/login.keychain-db');
  function run(command, args, input = '') {
    return spawnSync(command, args, {
      env: { PATH: '/usr/bin:/bin', HOME: home },
      input,
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    });
  }
  function refuse(why) {
    throw new Failure(
      `${why}; nothing was stored and the clipboard was cleared`,
    );
  }
  // Sends the clipboard's token and reads the item back
  function send() {
    const pasted = run(pbpaste, []);
    if (pasted.status !== 0) refuse('could not read the clipboard');
    const token = pasted.stdout.trim();
    if (token === '') refuse('the clipboard is empty');
    if (token.length > MAX_TOKEN) {
      refuse(`the token is ${token.length} characters, more than ${MAX_TOKEN}`);
    }
    if (!TOKEN.test(token)) {
      refuse('the clipboard holds a character other than A-Za-z0-9+/=_.-');
    }
    const line = `add-generic-password -U -s ${service} -a ${account} -w ${token} ${keychain}\n`;
    if (/[\s"'\\]/.test(keychain) || Buffer.byteLength(line) > MAX_LINE) {
      refuse('the names or the keychain path cannot be sent whole');
    }
    // `security -i` exits 0 even when its command fails, so only the read-back
    // says whether the value is stored
    run(security, ['-i'], line);
    const back = run(security, [
      'find-generic-password',
      ...['-s', service, '-a', account, '-w'],
      keychain,
    ]);
    return { token, back };
  }

  let sent;
  try {
    sent = send();
  } finally {
    // The token does not stay on the clipboard, whatever happened
    if (run(pbcopy, []).status !== 0) {
      // oxlint-disable-next-line no-unsafe-finally -- a token left on the clipboard outranks any other failure
      throw new Failure(
        'the clipboard could not be cleared; clear it yourself',
      );
    }
  }
  const { token, back } = sent;
  if (back.status !== 0) {
    throw new Failure(
      'could not read the item back; the clipboard was cleared, copy the token and run again',
    );
  }
  const stored = back.stdout.replace(/\n$/, '');
  say(`clipboard token length: ${token.length}`);
  say(`stored length: ${stored.length}`);
  if (stored !== token) {
    throw new Failure(
      'the stored value differs; the clipboard was cleared, copy the token and run again',
    );
  }
  say(
    `OK: Keychain item ${service} (account ${account}) holds the token; the clipboard was cleared`,
  );
}

function say(line) {
  process.stdout.write(`keychain-put: ${line}\n`);
}

// Returns the exit code. `commands` replaces the macOS commands in tests;
// nothing on the command line or in the environment can.
export function put(argv, commands = {}) {
  try {
    store(argv, { ...DEFAULTS, ...commands });
    return 0;
  } catch (error) {
    const why = error instanceof Failure ? error.message : 'unexpected error';
    process.stderr.write(`keychain-put: FAIL: ${why}\n`);
    return 1;
  }
}

// realpath: a symlinked path must still run, not exit 0 having done nothing
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = put(process.argv.slice(2));
}

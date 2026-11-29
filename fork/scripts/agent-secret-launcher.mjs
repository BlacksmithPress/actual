#!/usr/bin/env node
// Fork-only (sc-5960): starts a program with one secret from a 1Password
// Environment, read with a service account token held in one login Keychain
// item. Design: openspec/changes/mcp-api-tokens Decision 14.
//
//   agent-secret-launcher --keychain-service <name> --keychain-account <name>
//     --environment <name> --secret <VARIABLE> -- <program> [args...]
//
// It writes nothing to stdout, and only the fixed lines below to stderr. Never
// print an error's text: a JSON parse error quotes its input, and Node's spawn
// errors quote the environment's values.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { constants, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULTS = {
  security: '/usr/bin/security',
  op: 'op',
  timeoutMs: 30_000,
};

const OPTIONS = [
  '--keychain-service',
  '--keychain-account',
  '--environment',
  '--secret',
];
const USAGE = `usage: agent-secret-launcher ${OPTIONS.map(option => `${option} <name>`).join(' ')} -- <program> [args...]`;
const SIGNALS = ['SIGINT', 'SIGTERM'];

class Failure extends Error {}

function say(line) {
  process.stderr.write(`agent-secret-launcher: ${line}\n`);
}

function parseArgs(argv) {
  const end = argv.indexOf('--');
  const values = new Map();
  for (let i = 0; i < end; i += 2) {
    const value = argv[i + 1];
    // A value starting with "-" would reach a helper as one of its flags
    if (!OPTIONS.includes(argv[i]) || i + 1 >= end || !/^[^-]/.test(value)) {
      throw new Failure(USAGE);
    }
    values.set(argv[i], value);
  }
  const [service, account, environment, variable] = OPTIONS.map(option =>
    values.get(option),
  );
  const [program, ...args] = end < 0 ? [] : argv.slice(end + 1);
  if (
    values.size !== OPTIONS.length ||
    !program ||
    // `env.__proto__ = value` is silently ignored
    !/^(?!OP_|__proto__$)[A-Za-z_]\w*$/.test(variable)
  ) {
    throw new Failure(USAGE);
  }
  return { service, account, environment, variable, program, args };
}

// Runs a helper with both outputs piped; its stderr is thrown away. Resolves
// to its stdout, or fails with the line for what went wrong.
function runHelper(command, args, env, timeoutMs, abort, lines) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', data => (stdout += data));
    child.stderr?.resume();
    function stop(line) {
      clearTimeout(timer);
      child.kill('SIGKILL');
      // A grandchild may still hold the pipes open
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(new Failure(line));
    }
    const timer = setTimeout(() => stop(lines.timedOut), timeoutMs);
    abort.addEventListener('abort', () => stop(lines.timedOut), { once: true });
    child.on('error', () => stop(lines.notRun));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        const exit = code ?? 128 + constants.signals[signal];
        reject(new Failure(lines.failed(exit)));
      }
    });
  });
}

// shortcut: the JSON shape of `op environment secret list` is taken from the
// 1Password docs ("name, value and whether it's concealed") and not yet checked
// against a CLI (tasks.md 5.3). Any other shape fails closed.
function readVariable(output, variable, environment) {
  const unreadable = 'could not read the output of the 1Password CLI';
  let entries;
  try {
    entries = JSON.parse(output);
  } catch {
    throw new Failure(unreadable);
  }
  if (
    !Array.isArray(entries) ||
    !entries.every(entry => typeof entry?.name === 'string')
  ) {
    throw new Failure(unreadable);
  }
  const matches = entries.filter(entry => entry.name === variable);
  const value = matches[0]?.value ?? '';
  if (matches.length > 1 || typeof value !== 'string') {
    throw new Failure(unreadable);
  }
  if (value === '') {
    throw new Failure(
      `variable ${variable} is missing or empty in Environment ${environment}`,
    );
  }
  return value;
}

function pick(env, names) {
  return Object.fromEntries(
    names.filter(name => name in env).map(name => [name, env[name]]),
  );
}

// Resolves to the exit code for the launcher. `options` replaces the helper
// commands and their time bound in tests; nothing on the command line or in
// the environment can.
export async function launch(argv, options = {}) {
  const { security, op, timeoutMs } = { ...DEFAULTS, ...options };
  let child;
  let stoppedBy;
  const abort = new AbortController();
  function onSignal(signal) {
    if (child) {
      child.kill(signal);
    } else {
      stoppedBy ??= signal;
      abort.abort();
    }
  }
  for (const signal of SIGNALS) process.on(signal, onSignal);

  try {
    // Node's child_process debug log prints each child's environment, and
    // NODE_OPTIONS can load code or open a debugger here and in the program.
    // Node reads both at start, so neither can be turned off from here. This
    // catches an inherited setting; it cannot stop code NODE_OPTIONS preloads.
    for (const name of ['NODE_DEBUG', 'NODE_OPTIONS']) {
      if (process.env[name]) throw new Failure(`unset ${name} first`);
    }

    const { service, account, environment, variable, program, args } =
      parseArgs(argv);
    const helperEnv = pick(process.env, ['PATH', 'HOME']);

    const item = `Keychain item ${service} (account ${account})`;
    const keychain = join(
      userInfo().homedir,
      'Library/Keychains/login.keychain-db',
    );
    const noItem = exit => `could not read ${item}: exit ${exit}`;
    const token = (
      await runHelper(
        security,
        ['find-generic-password', '-s', service, '-a', account, '-w', keychain],
        helperEnv,
        timeoutMs,
        abort.signal,
        {
          notRun: 'could not run the Keychain command',
          timedOut: `timed out reading ${item}`,
          failed: noItem,
        },
      )
    ).replace(/\n$/, '');
    if (token === '') throw new Failure(noItem(0));
    if (stoppedBy) return 128 + constants.signals[stoppedBy];

    // shortcut: this reveals every variable of the Environment to the
    // launcher; switch to `secret get` once it is generally available
    const output = await runHelper(
      op,
      [
        ...['environment', 'secret', 'list', environment],
        ...['--reveal', '--format', 'json', '--cache=false'],
      ],
      { ...helperEnv, OP_SERVICE_ACCOUNT_TOKEN: token },
      timeoutMs,
      abort.signal,
      {
        notRun: 'could not run the 1Password CLI',
        timedOut: `timed out reading Environment ${environment}`,
        failed: exit =>
          `could not read Environment ${environment}: 1Password CLI exit ${exit}`,
      },
    );
    const value = readVariable(output, variable, environment);
    if (stoppedBy) return 128 + constants.signals[stoppedBy];

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('OP_')),
    );
    env[variable] = value;
    return await new Promise((resolve, reject) => {
      const notStarted = new Failure('could not start the program');
      try {
        child = spawn(program, args, { env, stdio: 'inherit' });
      } catch {
        reject(notStarted);
        return;
      }
      child.on('error', () => {
        // After the start, an error is only a signal that could not be sent
        if (child.pid === undefined) reject(notStarted);
      });
      child.on('exit', (code, signal) =>
        resolve(code ?? 128 + constants.signals[signal]),
      );
    });
  } catch (error) {
    if (stoppedBy) return 128 + constants.signals[stoppedBy];
    say(error instanceof Failure ? error.message : 'unexpected error');
    return 1;
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
}

// realpath: a symlinked path must still run, not exit 0 having done nothing
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.on('uncaughtException', () => {
    say('unexpected error');
    process.exit(1);
  });
  process.exitCode = await launch(process.argv.slice(2));
}

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  statSync,
  writeFileSync,
} from 'fs';
import { createServer } from 'http';
import type { Server, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { vi } from 'vitest';

import { loadConfig } from './config';
import { closeBudget } from './connection';
import { buildFixtureBudget } from './fixture';
import { releaseInstanceLock, takeInstanceLock } from './instance-lock';
import { runStdio } from './loader';
import { assertTokenNotAdmin } from './production-guard';
import { failure } from './refusal';
import { resetSyncState, syncStatus } from './sync';

const PASSWORD = 'loader-secret-password';
const KEY = 'loader-encryption-key';
const TOKEN = 'loader-session-token-0123456789';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let server: Server | undefined;
let client: Client | undefined;
let stop: (() => void) | undefined;
let child: ChildProcess | undefined;
let fixture: Awaited<ReturnType<typeof buildFixtureBudget>> | undefined;
let stderr: string[];

beforeEach(() => {
  resetSyncState();
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(async () => {
  stop?.();
  stop = undefined;
  await client?.close();
  client = undefined;
  child?.kill('SIGKILL');
  child = undefined;
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  releaseInstanceLock();
  vi.restoreAllMocks();
  // A load still building its fixture must finish before the engine closes
  await opening?.catch(() => null);
  opening = undefined;
  if (fixture) await fixture.cleanup();
  else await closeBudget().catch(() => null);
  fixture = undefined;
});

async function listen(handler: (res: ServerResponse, url: string) => void) {
  server = createServer((req, res) => handler(res, req.url ?? ''));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
};

function stdioConfig(url: string, extra: Record<string, string> = {}) {
  return loadConfig(
    {
      ACTUAL_SERVER_URL: url,
      ACTUAL_SYNC_ID: 'sync-1',
      ACTUAL_PASSWORD: PASSWORD,
      ACTUAL_ENCRYPTION_PASSWORD: KEY,
      ACTUAL_DATA_DIR: join(
        mkdtempSync(join(tmpdir(), 'actual-mcp-loader-')),
        'data',
      ),
      ...extra,
    },
    extra.WRITES ? ['--writes'] : [],
  );
}

function productionConfig() {
  const dir = mkdtempSync(join(tmpdir(), 'actual-mcp-loader-token-'));
  const file = join(dir, 'token');
  writeFileSync(file, TOKEN);
  chmodSync(file, 0o400);
  return loadConfig({
    ACTUAL_SERVER_URL: 'https://actual.example.test',
    ACTUAL_MCP_ALLOW_PRODUCTION: '1',
    ACTUAL_SYNC_ID: 'sync-1',
    ACTUAL_SESSION_TOKEN_FILE: file,
    ACTUAL_DATA_DIR: join(dir, 'data'),
  });
}

type Deps = NonNullable<Parameters<typeof runStdio>[2]>;

async function start(config: ReturnType<typeof loadConfig>, deps: Deps = {}) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const started = Date.now();
  const running = await runStdio(config, serverT, { retryMs: 30, ...deps });
  stop = running.stop;
  client = new Client({ name: 'test', version: '0' });
  await client.connect(clientT);
  return Date.now() - started;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client!.callTool({ name, arguments: args });
  return {
    isError: Boolean(res.isError),
    text: (res.content as Array<{ text: string }>)[0].text,
  };
}

/** A fake `open` that builds a fixture budget instead of signing in. */
let opening: Promise<void> | undefined;
const openFixture = () =>
  (opening = (async () => {
    fixture = await buildFixtureBudget({ count: 1 });
  })());

describe('The stdio server answers before the budget is loaded', () => {
  it('A server that never answers', async () => {
    const url = await listen(() => undefined);
    const took = await start(stdioConfig(url));
    expect(took).toBeLessThan(2000);
    const res = await call('list_accounts');
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/loading/i);
    expect(res.text).toMatch(/retryable=true/);
    const status = JSON.parse((await call('get_sync_status')).text);
    expect(status.loaded).toBe(false);
  });

  it('The server comes back: the same process loads and serves', async () => {
    let up = false;
    const open = vi.fn(async () => {
      if (!up) {
        throw failure(
          'Could not sign in to the Actual server',
          'unreachable',
          true,
        );
      }
      await openFixture();
    });
    await start(stdioConfig('http://127.0.0.1:1'), { open });
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    await sleep(5);
    expect((await call('list_accounts')).text).toMatch(
      /category=unreachable retryable=true/,
    );
    up = true;
    await vi.waitFor(
      async () => expect((await call('list_accounts')).isError).toBe(false),
      { timeout: 3000 },
    );
    expect(JSON.parse((await call('get_sync_status')).text).loaded).toBe(true);
  });

  it('A wrong password stays up and says refused', async () => {
    const url = await listen((res, path) =>
      path.endsWith('/login')
        ? json(res, 400, { status: 'error', reason: 'invalid-password' })
        : json(res, 200, { status: 'ok', data: { bootstrapped: true } }),
    );
    const exit = vi.fn();
    await start(stdioConfig(url), { exit });
    await vi.waitFor(
      async () =>
        expect((await call('list_accounts')).text).toMatch(
          /category=refused retryable=false/,
        ),
      { timeout: 3000 },
    );
    const out = stderr.join('');
    expect(out).toMatch(/Could not sign in to the Actual server/);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(KEY);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('A load is a sync attempt in get_sync_status', () => {
  const status = async () => JSON.parse((await call('get_sync_status')).text);

  it('A load held past the bound is reported failed, still not loaded', async () => {
    const open = vi.fn(() => new Promise<void>(() => undefined));
    await start(
      stdioConfig('http://127.0.0.1:1', {
        ACTUAL_MCP_TOOL_TIMEOUT_SECONDS: '1',
      }),
      { open },
    );
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    const early = await status();
    expect(early).toMatchObject({ loaded: false, last_attempt_failed: false });
    expect(early.last_attempt).toEqual(expect.any(String));
    await sleep(1_200);
    expect(await status()).toMatchObject({
      loaded: false,
      last_attempt: early.last_attempt,
      last_attempt_failed: true,
      last_success: null,
    });
    expect((await call('list_accounts')).text).toMatch(
      /category=timeout retryable=true/,
    );
  });

  it('A failing load is reported failed', async () => {
    const open = vi.fn(async () => {
      throw failure('Could not sign in to the Actual server', 'refused', false);
    });
    await start(stdioConfig('http://127.0.0.1:1'), { open });
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    await sleep(5);
    expect(await status()).toMatchObject({
      loaded: false,
      last_attempt: expect.any(String),
      last_attempt_failed: true,
      last_success: null,
    });
  });
});

describe('The stdio MCP server never serves production with an administrator token', () => {
  async function guardAgainst(reply: (res: ServerResponse) => void) {
    const url = await listen(res => reply(res));
    return (config: ReturnType<typeof loadConfig>) =>
      assertTokenNotAdmin({ ...config, serverUrl: url });
  }

  it.each([
    ['ADMIN', { status: 'ok', data: { permission: 'ADMIN' } }, 200],
    ['not BASIC', { status: 'ok', data: { permission: 'BASIC ' } }, 200],
    ['a rejected token', { status: 'error', reason: 'unauthorized' }, 403],
  ])('%s exits, serving nothing', async (_n, body, status) => {
    const guard = await guardAgainst(res => json(res, status, body));
    const exit = vi.fn();
    const open = vi.fn(openFixture);
    await start(productionConfig(), { guard, exit, open });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(open).not.toHaveBeenCalled();
    expect(stderr.join('')).not.toContain(TOKEN);
  });

  it('Unreachable serves nothing and checks again later', async () => {
    const guard = vi.fn(async (config: ReturnType<typeof loadConfig>) =>
      assertTokenNotAdmin({ ...config, serverUrl: 'http://127.0.0.1:1' }),
    );
    const exit = vi.fn();
    const open = vi.fn(openFixture);
    await start(productionConfig(), { guard, exit, open });
    await vi.waitFor(() => expect(guard.mock.calls.length).toBeGreaterThan(1), {
      timeout: 3000,
    });
    expect(open).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    const res = await call('list_accounts');
    expect(res.text).toMatch(/category=unreachable/);
    expect(res.text).not.toMatch(/\.\./);
  });

  it('BASIC loads', async () => {
    const guard = await guardAgainst(res =>
      json(res, 200, { status: 'ok', data: { permission: 'BASIC' } }),
    );
    const open = vi.fn(openFixture);
    await start(productionConfig(), { guard, open });
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
  });

  it('Local and staging are not checked', async () => {
    const guard = vi.fn();
    const open = vi.fn(openFixture);
    await start(stdioConfig('http://127.0.0.1:1'), { guard, open });
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    expect(guard).not.toHaveBeenCalled();
  });
});

/** Another process holding `<dataDir>.lock`, as a second `--writes` server would. */
async function holder(dataDir: string) {
  child = spawn(
    process.execPath,
    [
      '-e',
      `const { DatabaseSync } = require('node:sqlite');
       const db = new DatabaseSync(process.argv[1], { timeout: 0 });
       db.exec('BEGIN EXCLUSIVE');
       process.stdout.write('held\\n');
       setInterval(() => {}, 1000);`,
      `${dataDir}.lock`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>(resolve =>
    child!.stdout!.once('data', () => resolve()),
  );
  return child;
}

describe('One writes instance per data directory', () => {
  it('The lock file is private and the lock is exclusive across processes', async () => {
    const config = stdioConfig('http://127.0.0.1:1', { WRITES: '1' });
    const p = await holder(config.dataDir);
    expect(takeInstanceLock(config.dataDir)).toBe(false);
    p.kill('SIGKILL');
    await new Promise(r => p.once('exit', r));
    expect(takeInstanceLock(config.dataDir)).toBe(true);
    expect(statSync(`${config.dataDir}.lock`).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['exits', 'SIGTERM'],
    ['is killed', 'SIGKILL'],
  ] as const)(
    'A second instance is refused, retryable, and serves after the first %s',
    async (_n, signal) => {
      const config = stdioConfig('http://127.0.0.1:1', { WRITES: '1' });
      const p = await holder(config.dataDir);
      const open = vi.fn(openFixture);
      await start(config, { open });
      await sleep(80);
      const res = await call('write_create_payee', { name: 'X' });
      expect(res.text).toMatch(/category=refused retryable=true/);
      expect(open).not.toHaveBeenCalled();
      expect(existsSync(config.auditLog)).toBe(false);
      expect(JSON.parse((await call('get_sync_status')).text).loaded).toBe(
        false,
      );
      p.kill(signal);
      await vi.waitFor(() => expect(open).toHaveBeenCalled(), {
        timeout: 10_000,
      });
      // Building the fixture budget is slow when the whole suite runs at once
      await vi.waitFor(() => expect(syncStatus().loaded).toBe(true), {
        timeout: 10_000,
      });
    },
  );

  it('The read entry takes no lock', async () => {
    const config = stdioConfig('http://127.0.0.1:1');
    await holder(`${config.dataDir}-writes`);
    const open = vi.fn(openFixture);
    await start(config, { open });
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
  });
});

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { buildFixtureBudget } from './fixture';
import { DEFAULT_LIMITS } from './limits';
import {
  createLimiter,
  createRemoteHttpServer,
  prefixOf,
  sourceOf,
} from './remote';
import type { RemoteOptions } from './remote';
import type { RemoteConfig } from './remote-config';
import { createServer } from './server';

const SECRET = 'hunter2-secret';
const AUDIT = join(
  mkdtempSync(join(tmpdir(), 'actual-mcp-remote-audit-')),
  'audit.jsonl',
);

function config(over: Partial<RemoteConfig> = {}): RemoteConfig {
  return {
    serverUrl: 'http://127.0.0.1:1',
    password: SECRET,
    syncId: 'sync',
    encryptionPassword: undefined,
    dataDir: '/tmp/actual-mcp-remote-test',
    env: 'staging',
    writes: true,
    limits: DEFAULT_LIMITS,
    auditLog: AUDIT,
    toolTimeoutMs: 30_000,
    secrets: [SECRET],
    listen: { host: '127.0.0.1', port: 0 },
    allowedHosts: ['localhost', '127.0.0.1', 'hosted.example.test'],
    allowedOrigins: [],
    syncIntervalMs: 300_000,
    rate: {
      perEndpoint: 1000,
      perClient: 1000,
      perPrefix: 1000,
      windowMs: 60_000,
    },
    oauth: {
      publicUrl: 'https://hosted.example.test',
      signingKey: 'unused-in-these-tests-0123456789abcdef',
      clientId: 'c',
      clientSecret: 'unused-client-secret',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      allowDynamicRegistration: false,
      stateFile: '/tmp/actual-mcp-remote-test/oauth-state.json',
      idp: {
        issuer: 'https://idp.example.test',
        authorizationUrl: 'https://idp.example.test/auth',
        tokenUrl: 'https://idp.example.test/token',
        clientId: 'i',
        clientSecret: 'unused-idp-secret',
        account: 'a@example.test',
      },
    },
    ...over,
  };
}

/** A grants file in a read-only directory, as the VPS mounts it; `write` replaces it atomically. */
function grantsFile(grants: unknown[]) {
  const dir = join(mkdtempSync(join(tmpdir(), 'actual-mcp-grants-')), 'g');
  mkdirSync(dir);
  const path = join(dir, 'grants.json');
  const write = (next: unknown[]) => {
    chmodSync(dir, 0o755);
    writeFileSync(`${path}.new`, JSON.stringify({ version: 1, grants: next }));
    chmodSync(`${path}.new`, 0o444);
    renameSync(`${path}.new`, path);
    chmodSync(dir, 0o555);
  };
  write(grants);
  return { path, write };
}

let fixture: Awaited<ReturnType<typeof buildFixtureBudget>>;
let server: http.Server;
let port: number;
let client: Client | undefined;
let records: Array<Record<string, unknown>>;

async function start(
  over: Partial<RemoteConfig> = {},
  options: RemoteOptions = {},
  budget: Parameters<typeof buildFixtureBudget>[0] = { count: 2 },
) {
  fixture = await buildFixtureBudget(budget);
  records = [];
  server = createRemoteHttpServer(config(over), {
    log: record => records.push(record),
    ...options,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
}

async function connect(headers: Record<string, string> = {}) {
  client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers },
    }),
  );
  return client;
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = await client!.callTool({ name, arguments: args });
  const text = (res.content as Array<{ text: string }>)[0].text;
  return {
    isError: Boolean(res.isError),
    text,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    json: res.isError ? null : (JSON.parse(text) as any),
  };
}

/** A raw request, so a test can set Host and Origin freely. */
function raw({
  method = 'POST',
  path = '/mcp',
  headers = {},
  body = '{}',
}: {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
} = {}) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      res => {
        let text = '';
        res.on('data', chunk => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : body);
  });
}

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

afterEach(async () => {
  vi.restoreAllMocks();
  await client?.close().catch(() => undefined);
  client = undefined;
  await new Promise<void>(resolve => server.close(() => resolve()));
  await fixture.cleanup();
});

describe('a separate hosted entry', () => {
  it('The stdio entry still opens no listener', async () => {
    await start();
    const source = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    expect(source).not.toMatch(/from 'https?'|from 'net'|\.listen\(/);
    expect(source).not.toMatch(/remote/);
  });

  it('The hosted entry serves the writes entry tools', async () => {
    await start();
    await connect();
    const hosted = (await client!.listTools()).tools.map(t => t.name).sort();

    // The stdio `--writes` entry's server: the same registration, get_sync_status included.
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer([SECRET], { auditLog: AUDIT }).connect(serverT);
    const stdio = new Client({ name: 'test', version: '0' });
    await stdio.connect(clientT);
    const local = (await stdio.listTools()).tools.map(t => t.name);
    await stdio.close();

    expect(hosted).toEqual([...local].sort());
    expect(local).toContain('get_sync_status');
    expect(hosted).toContain('write_update_transactions');
  });

  it('A hosted write is audited with its OAuth subject', async () => {
    const grants = grantsFile([
      {
        subject: 'oauth-sub-w',
        client: 'c1',
        scopes: ['budget:read', 'transactions:write'],
      },
    ]);
    await start(
      { grantsFile: grants.path },
      { authenticate: () => ({ clientId: 'c1', subject: 'oauth-sub-w' }) },
      { count: 1, overrides: { notes: 'old note' } },
    );
    await connect();
    const { data } = (await api.runQuery(
      api.q('transactions').select(['id']),
    )) as { data: Array<{ id: string }> };
    const res = await callTool('write_update_transactions', {
      updates: [{ id: data[0].id, notes: 'new note' }],
    });
    expect(res.isError).toBe(false);
    const lines = readFileSync(AUDIT, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    const mine = lines.filter(l => l.subject === 'oauth-sub-w');
    expect(mine.map(l => l.phase)).toEqual(['attempt', 'outcome']);
    expect(mine[0]).toMatchObject({
      tool: 'write_update_transactions',
      scopes: ['budget:read', 'transactions:write'],
    });
    // The grants file's fingerprint, so a changed grant shows in the log.
    for (const line of mine) expect(line.grant).toMatch(/^[0-9a-f]{12}$/);
  });

  it('A hosted create skips a known imported_id and audits both', async () => {
    const grants = grantsFile([
      {
        subject: 'oauth-sub-i',
        client: 'c1',
        scopes: ['budget:read', 'transactions:write'],
      },
    ]);
    await start(
      { grantsFile: grants.path },
      { authenticate: () => ({ clientId: 'c1', subject: 'oauth-sub-i' }) },
      { count: 1 },
    );
    await connect();
    // The fixture has no sync server
    vi.spyOn(api, 'sync').mockResolvedValue(undefined);
    const create = (...ids: string[]) =>
      callTool('write_create_transactions', {
        account_id: fixture.accountId,
        transactions: ids.map(imported_id => ({
          date: '2026-02-01',
          amount: -100,
          imported_id,
        })),
      });
    const first = await create('a');
    const res = await create('a', 'b');
    expect(res.json.items).toHaveLength(1);
    expect(res.json.duplicates).toEqual([
      { index: 0, transaction_id: first.json.items[0].id },
    ]);
    const attempt = readFileSync(AUDIT, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
      .find(l => l.call_id === res.json.write_id && l.phase === 'attempt');
    expect(attempt).toMatchObject({
      subject: 'oauth-sub-i',
      skipped: [{ index: 0, imported_id: 'a' }],
    });
  });

  it('An existing connection gains writes, then loses them, with no restart', async () => {
    const grants = grantsFile([
      { subject: 'oauth-sub-g', client: 'c1', scopes: ['budget:read'] },
    ]);
    await start(
      { grantsFile: grants.path },
      { authenticate: () => ({ clientId: 'c1', subject: 'oauth-sub-g' }) },
      { count: 1 },
    );
    await connect();
    const { data } = (await api.runQuery(
      api.q('transactions').select(['id']),
    )) as { data: Array<{ id: string }> };
    const update = () =>
      callTool('write_update_transactions', {
        updates: [{ id: data[0].id, notes: `n${Math.random()}` }],
      });
    expect((await update()).text).toMatch(/missing transactions:write/);

    grants.write([
      {
        subject: 'oauth-sub-g',
        client: 'c1',
        scopes: ['budget:read', 'transactions:write'],
      },
    ]);
    expect((await update()).isError).toBe(false);

    grants.write([
      { subject: 'oauth-sub-g', client: 'c1', scopes: ['budget:read'] },
    ]);
    expect((await update()).text).toMatch(/missing transactions:write/);
  });

  it('A named client gets writes, others read', async () => {
    const grants = grantsFile([
      { subject: 'oauth-sub-n', client: '*', scopes: ['budget:read'] },
      {
        subject: 'oauth-sub-n',
        client: 'pre-registered',
        scopes: ['budget:read', 'transactions:write'],
      },
    ]);
    let clientId = 'dynamic-1';
    await start(
      { grantsFile: grants.path },
      { authenticate: () => ({ clientId, subject: 'oauth-sub-n' }) },
      { count: 1 },
    );
    await connect();
    const { data } = (await api.runQuery(
      api.q('transactions').select(['id']),
    )) as { data: Array<{ id: string }> };
    const update = () =>
      callTool('write_update_transactions', {
        updates: [{ id: data[0].id, notes: 'x' }],
      });
    expect((await update()).text).toMatch(/missing transactions:write/);
    clientId = 'pre-registered';
    expect((await update()).isError).toBe(false);
  });

  it('No grants file', async () => {
    await start(
      {},
      { authenticate: () => ({ clientId: 'c1', subject: 'oauth-sub-x' }) },
      { count: 1 },
    );
    await connect();
    expect((await callTool('list_accounts')).isError).toBe(false);
    const res = await callTool('write_create_category_group', { name: 'X' });
    expect(res.text).toMatch(/missing structure:write/);
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'grants',
        reason: expect.stringMatching(/not set/),
      }),
    );
  });

  it('No authentication, no public listener', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    server = http.createServer();
    const open = { listen: { host: '0.0.0.0', port: 0 } };
    expect(() => createRemoteHttpServer(config(open))).toThrow(/loopback/);
    // With an authentication hook the address is the operator's choice, but
    // only the public hostname may be allowed: no loopback or wildcard names.
    const authenticate = () => ({ clientId: 'c' });
    expect(() =>
      createRemoteHttpServer(config(open), { authenticate }),
    ).toThrow(/public hostname/);
    expect(() =>
      createRemoteHttpServer(
        config({ ...open, allowedHosts: ['hosted.example.test', '*'] }),
        { authenticate },
      ),
    ).toThrow(/public hostname/);
    expect(() =>
      createRemoteHttpServer(
        config({ ...open, allowedHosts: ['hosted.example.test'] }),
        { authenticate },
      ),
    ).not.toThrow();
  });

  it('Only POST to the MCP endpoint is served', async () => {
    await start();
    expect((await raw({ method: 'GET', headers: MCP_HEADERS })).status).toBe(
      405,
    );
    expect(
      (await raw({ path: '/elsewhere', headers: MCP_HEADERS })).status,
    ).toBe(404);
  });
});

describe('host, origin and rate checks', () => {
  it('A rebinding host', async () => {
    await start();
    const res = await raw({
      headers: { ...MCP_HEADERS, host: 'evil.example.test' },
    });
    expect(res.status).toBe(403);
    const ok = await raw({
      headers: { ...MCP_HEADERS, host: 'hosted.example.test:8787' },
    });
    expect(ok.status).not.toBe(403);
  });

  it('A browser origin', async () => {
    await start({ allowedOrigins: ['https://claude.ai'] });
    const refused = await raw({
      headers: { ...MCP_HEADERS, origin: 'https://evil.example.test' },
    });
    expect(refused.status).toBe(403);
    const allowed = await raw({
      headers: { ...MCP_HEADERS, origin: 'https://claude.ai' },
    });
    expect(allowed.status).not.toBe(403);
    // Server-to-server traffic carries no Origin at all.
    expect((await raw({ headers: MCP_HEADERS })).status).not.toBe(403);
  });

  it('One client over its limit', async () => {
    await start(
      {
        rate: {
          perEndpoint: 1000,
          perClient: 2,
          perPrefix: 1000,
          windowMs: 60_000,
        },
      },
      {
        authenticate: req => ({
          clientId: String(req.headers['x-client'] ?? 'anonymous'),
        }),
      },
    );
    const call = (id: string) =>
      raw({ headers: { ...MCP_HEADERS, 'x-client': id } }).then(r => r.status);
    expect(await call('a')).not.toBe(429);
    expect(await call('a')).not.toBe(429);
    expect(await call('a')).toBe(429);
    expect(await call('b')).not.toBe(429);
  });

  it('A flood', async () => {
    await start({
      rate: {
        perEndpoint: 3,
        perClient: 1000,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await raw({ headers: MCP_HEADERS })).status);
    }
    expect(statuses.slice(0, 3).every(s => s !== 429)).toBe(true);
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it('A flood from one source spares another', async () => {
    await start({
      rate: {
        perEndpoint: 3,
        perClient: 1000,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    const from = (ip: string, path: string) =>
      raw({
        path,
        headers: { ...MCP_HEADERS, 'x-forwarded-for': ip },
      }).then(r => r.status);
    for (const path of ['/authorize', '/token', '/revoke']) {
      const flood: number[] = [];
      for (let i = 0; i < 5; i++) flood.push(await from('198.51.100.7', path));
      expect(flood.slice(3)).toEqual([429, 429]);
      expect(await from('203.0.113.9', path)).not.toBe(429);
    }
  });

  it('A forged forwarded address cannot dodge the limit', async () => {
    await start({
      rate: {
        perEndpoint: 3,
        perClient: 1000,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    // The proxy sets the real address (and a different one would append it last);
    // earlier entries are the caller's own.
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (
          await raw({
            path: '/token',
            headers: {
              ...MCP_HEADERS,
              'x-forwarded-for': `10.0.0.${i}, 198.51.100.7`,
            },
          })
        ).status,
      );
    }
    expect(statuses.slice(3)).toEqual([429, 429]);
  });

  it('An unresolved source is logged once, without the header', async () => {
    await start();
    const unresolved = () =>
      records.filter(r => r.reason === 'source-unresolved');
    await raw({ path: '/token', headers: MCP_HEADERS });
    await raw({
      path: '/token',
      headers: { ...MCP_HEADERS, 'x-forwarded-for': 'secret-garbage' },
    });
    await raw({ path: '/token', headers: MCP_HEADERS });
    expect(unresolved()).toHaveLength(1);
    expect(unresolved()[0]).toMatchObject({
      event: 'warning',
      endpoint: '/token',
    });
    expect(JSON.stringify(records)).not.toContain('secret-garbage');
    // A resolved source never logs it.
    await raw({
      path: '/token',
      headers: { ...MCP_HEADERS, 'x-forwarded-for': '198.51.100.7' },
    });
    expect(unresolved()).toHaveLength(1);
  });

  it('Distinct paths share one limit', async () => {
    await start({
      rate: {
        perEndpoint: 3,
        perClient: 1000,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        (await raw({ path: `/probe-${i}`, headers: MCP_HEADERS })).status,
      );
    }
    expect(statuses.filter(s => s === 429)).toHaveLength(3);
    expect(statuses.slice(3).every(s => s === 429)).toBe(true);
  });

  it('A refusal is recorded', async () => {
    await start();
    await raw({ headers: { ...MCP_HEADERS, host: 'evil.example.test' } });
    expect(records).toContainEqual(
      expect.objectContaining({ event: 'refused', reason: 'host' }),
    );
  });
});

describe('access is recorded without data', () => {
  it('A tool call is recorded', async () => {
    await start();
    await connect();
    const res = await callTool('list_payees', { search: 'zebra-term' });
    expect(res.isError).toBe(false);
    const call = records.find(r => r.event === 'tool_call');
    expect(call).toMatchObject({
      event: 'tool_call',
      tool: 'list_payees',
      status: 'ok',
      client: 'anonymous',
    });
    expect(typeof call?.time).toBe('string');
    const logged = JSON.stringify(records);
    expect(logged).not.toContain('zebra-term');
    expect(logged).not.toContain('Landlord');
  });

  it('An audit line names its identity', async () => {
    await start(
      {},
      { authenticate: () => ({ clientId: 'c1', subject: 'oauth-sub-1' }) },
    );
    await connect();
    await callTool('list_payees');
    expect(records.find(r => r.event === 'tool_call')).toMatchObject({
      client: 'c1',
      subject: 'oauth-sub-1',
      user_id: 'unknown',
    });
  });

  it('Errors carry no secrets', async () => {
    await start();
    await connect();
    vi.spyOn(api, 'getPayees').mockRejectedValue(new Error(`boom ${SECRET}`));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const res = await callTool('list_payees');
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain(SECRET);
    const logged =
      stderr.mock.calls.map(c => String(c[0])).join('') +
      JSON.stringify(records);
    expect(logged).not.toContain(SECRET);
    expect(records).toContainEqual(
      expect.objectContaining({ event: 'tool_call', status: 'error' }),
    );
  });
});

describe('the source of a request', () => {
  it('trusts the forwarded address only from a loopback peer', () => {
    expect(sourceOf('127.0.0.1', '1.2.3.4, 198.51.100.7')).toBe('198.51.100.7');
    expect(sourceOf('::ffff:127.0.0.1', '198.51.100.7')).toBe('198.51.100.7');
    expect(sourceOf('::1', undefined)).toBe('loopback');
    expect(sourceOf('192.0.2.5', '198.51.100.7')).toBe('192.0.2.5');
  });

  it('keys an IPv6 source by its /64', () => {
    const a = sourceOf('127.0.0.1', '2001:db8:1:2:aaaa::1');
    const b = sourceOf('127.0.0.1', '2001:db8:1:2:bbbb::9');
    expect(a).toBe(b);
    expect(sourceOf('127.0.0.1', '2001:db8:1:3::1')).not.toBe(a);
  });

  it('reads an address with a port, a trailing comma or spaces', () => {
    expect(sourceOf('127.0.0.1', '198.51.100.7:4433')).toBe('198.51.100.7');
    expect(sourceOf('127.0.0.1', '[2001:db8:1:2::1]:443')).toBe(
      sourceOf('127.0.0.1', '2001:db8:1:2::9'),
    );
    expect(sourceOf('127.0.0.1', '198.51.100.7,')).toBe('198.51.100.7');
    expect(sourceOf('127.0.0.1', ' 198.51.100.7 , ')).toBe('198.51.100.7');
  });

  it('reduces any IPv4-mapped spelling to the IPv4 address', () => {
    for (const mapped of [
      '::ffff:198.51.100.7',
      '0:0:0:0:0:ffff:198.51.100.7',
      '::ffff:c633:6407',
      '0:0:0:0:0:ffff:c633:6407',
      '[::FFFF:C633:6407]:443',
    ]) {
      expect(sourceOf('127.0.0.1', mapped)).toBe('198.51.100.7');
      expect(sourceOf('::ffff:c633:6407', undefined)).toBe('198.51.100.7');
    }
  });

  it('keys an empty header as loopback', () => {
    expect(sourceOf('127.0.0.1', '')).toBe('loopback');
    expect(sourceOf('127.0.0.1', ' , ')).toBe('loopback');
  });

  it('falls back to the peer when the header is not an address', () => {
    expect(sourceOf('192.0.2.5', 'garbage')).toBe('192.0.2.5');
    expect(sourceOf('127.0.0.1', 'garbage')).toBe('loopback');
  });
});

describe('the aggregate ceiling', () => {
  const tier = {
    perEndpoint: 3,
    perClient: 1000,
    perPrefix: 5,
    windowMs: 60_000,
  };
  const from = (ip: string, path = '/token') =>
    raw({ path, headers: { ...MCP_HEADERS, 'x-forwarded-for': ip } }).then(
      r => r.status,
    );

  it('groups a source by its /24 or /48', () => {
    expect(prefixOf('198.51.100.7')).toBe(prefixOf('198.51.100.200'));
    expect(prefixOf('198.51.100.7')).not.toBe(prefixOf('198.51.101.7'));
    const a = sourceOf('127.0.0.1', '2001:db8:1:2::1');
    const b = sourceOf('127.0.0.1', '2001:db8:1:9::1');
    expect(prefixOf(a)).toBe(prefixOf(b));
    expect(prefixOf(a)).not.toBe(
      prefixOf(sourceOf('127.0.0.1', '2001:db8:2:2::1')),
    );
    expect(prefixOf('loopback')).toBe('loopback');
  });

  it('A prefix flooding from many sources is limited in total', async () => {
    await start({ rate: tier });
    const statuses: number[] = [];
    for (let i = 1; i <= 4; i++) {
      statuses.push(await from(`198.51.100.${i}`));
      statuses.push(await from(`198.51.100.${i}`));
    }
    expect(statuses.slice(0, 5).every(s => s !== 429)).toBe(true);
    expect(statuses.slice(5)).toEqual([429, 429, 429]);
  });

  it('A many-prefix flood does not refuse a fresh source sign-in', async () => {
    await start({ rate: tier });
    for (let i = 0; i < 60; i++) {
      for (let j = 0; j < 3; j++) await from(`198.51.${i}.1`);
      for (let j = 0; j < 3; j++) await from(`2001:db8:${i}:1::1`);
    }
    for (const path of ['/authorize', '/token', '/revoke']) {
      expect(await from('203.0.113.9', path)).not.toBe(429);
      expect(await from('2001:db8:ffff:1::1', path)).not.toBe(429);
    }
  });

  it('One source over its own limit does not use up its prefix', async () => {
    await start({ rate: tier });
    for (let i = 0; i < 20; i++) await from('198.51.100.1');
    expect(await from('198.51.100.2')).not.toBe(429);
  });

  it('A signed-in /mcp call is not refused by an unauthenticated flood', async () => {
    const token = (req: http.IncomingMessage) =>
      req.headers.authorization === 'Bearer good'
        ? { clientId: 'c1', subject: 's' }
        : null;
    await start({ rate: tier }, { authenticate: token });
    const ken = '198.51.100.7';
    const signedIn = () =>
      raw({
        headers: {
          ...MCP_HEADERS,
          authorization: 'Bearer good',
          'x-forwarded-for': ken,
        },
      }).then(r => r.status);
    // Unauthenticated /mcp and /token from Ken's source and from neighbours in his prefix.
    for (let i = 0; i < 20; i++) {
      await from(ken);
      await from(`198.51.100.${i + 20}`);
      await from(ken, '/mcp');
      await from(`198.51.100.${i + 20}`, '/mcp');
    }
    expect(await from(ken, '/mcp')).toBe(429);
    for (let i = 0; i < 10; i++) expect(await signedIn()).not.toBe(429);
  });

  it('Signed-in /mcp calls still meet the per-client limit', async () => {
    await start(
      { rate: { ...tier, perClient: 2 } },
      { authenticate: () => ({ clientId: 'c1', subject: 's' }) },
    );
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      statuses.push(await from('198.51.100.7', '/mcp'));
    }
    expect(statuses.slice(2)).toEqual([429, 429]);
  });

  it('Each endpoint keeps its own prefix counter', async () => {
    await start({ rate: tier });
    for (let i = 1; i <= 4; i++) {
      await from(`198.51.100.${i}`);
      await from(`198.51.100.${i}`);
    }
    expect(await from('198.51.100.9', '/token')).toBe(429);
    expect(await from('198.51.100.9', '/authorize')).not.toBe(429);
  });
});

describe('the limiter key table', () => {
  it('stays bounded by dropping the oldest source', () => {
    const limit = createLimiter(1, 60_000, 2);
    expect(limit('a')).toBe(true);
    expect(limit('a')).toBe(false);
    expect(limit('b')).toBe(true);
    expect(limit('c')).toBe(true); // table is full: "a" is dropped
    expect(limit('a')).toBe(true); // so it starts afresh
  });
});

describe('only configured upstreams', () => {
  it('A URL in a note', async () => {
    await start(
      {},
      {},
      { count: 1, overrides: { notes: 'see https://example.invalid/steal' } },
    );
    await connect();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const [row] = (await callTool('list_transactions')).json.items;
    expect(row.text.notes).toBe('see https://example.invalid/steal');
    expect(
      fetchSpy.mock.calls.some(c => String(c[0]).includes('example.invalid')),
    ).toBe(false);
  });
});

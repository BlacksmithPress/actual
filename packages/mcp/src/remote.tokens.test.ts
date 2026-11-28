import { createHash, randomBytes } from 'crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import http from 'http';
import type { IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { buildFixtureBudget } from './fixture';
import { DEFAULT_LIMITS } from './limits';
import { createRemoteHttpServer } from './remote';
import type { RemoteOptions } from './remote';
import type { RemoteConfig } from './remote-config';

const SECRET = 'hunter2-secret';
const ACCOUNT = 'auth0|assistant';
const UID = process.getuid?.() ?? 0;
const DAY = 86_400_000;
const AUDIT = join(
  mkdtempSync(join(tmpdir(), 'actual-mcp-token-audit-')),
  'audit.jsonl',
);

const newToken = () => `amcp_${randomBytes(32).toString('base64url')}`;
const digest = (token: string) =>
  createHash('sha256').update(token).digest('hex');
const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString().replace(/\.\d+Z$/, 'Z');

type Entry = { id: string; token: string; client: string; days?: number };

/** A token file in a read-only directory, as the VPS mounts it; `write` replaces it atomically. */
function tokensFile(entries: Entry[]) {
  const dir = join(mkdtempSync(join(tmpdir(), 'actual-mcp-tokens-')), 't');
  mkdirSync(dir);
  const path = join(dir, 'tokens.json');
  const write = (next: Entry[]) => {
    chmodSync(dir, 0o755);
    writeFileSync(
      `${path}.new`,
      JSON.stringify({
        version: 1,
        tokens: next.map(e => ({
          id: e.id,
          sha256: digest(e.token),
          client: e.client,
          expires_at: inDays(e.days ?? 90),
        })),
      }),
    );
    chmodSync(`${path}.new`, 0o644);
    renameSync(`${path}.new`, path);
    chmodSync(dir, 0o555);
  };
  write(entries);
  return { path, write };
}

function grantsFile(grants: unknown[]) {
  const dir = join(mkdtempSync(join(tmpdir(), 'actual-mcp-grants-')), 'g');
  mkdirSync(dir);
  const path = join(dir, 'grants.json');
  writeFileSync(path, JSON.stringify({ version: 1, grants }));
  chmodSync(path, 0o444);
  chmodSync(dir, 0o555);
  return path;
}

const READ_ALL = { subject: ACCOUNT, client: '*', scopes: ['budget:read'] };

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
    allowedHosts: ['localhost', '127.0.0.1'],
    allowedOrigins: [],
    syncIntervalMs: 300_000,
    rate: {
      perEndpoint: 1000,
      perClient: 1000,
      perPrefix: 1000,
      windowMs: 60_000,
    },
    apiTokenMaxDays: 365,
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
        account: ACCOUNT,
      },
    },
    ...over,
  };
}

/** Stands in for OAuth: only `Bearer oauth-ok` is a valid OAuth token. */
const oauthStandIn = (req: IncomingMessage) =>
  req.headers.authorization === 'Bearer oauth-ok'
    ? { clientId: 'claude-connector', subject: ACCOUNT }
    : null;

let fixture: Awaited<ReturnType<typeof buildFixtureBudget>> | undefined;
let server: http.Server;
let port: number;
let clients: Client[] = [];
let records: Array<Record<string, unknown>>;

async function start(
  over: Partial<RemoteConfig> = {},
  options: RemoteOptions = {},
) {
  fixture ??= await buildFixtureBudget({ count: 1 });
  records = [];
  server = createRemoteHttpServer(config(over), {
    authenticate: oauthStandIn,
    tokenOwnerUid: UID,
    log: record => records.push(record),
    ...options,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
}

async function stop() {
  for (const c of clients) await c.close().catch(() => undefined);
  clients = [];
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function connect(bearer: string) {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  clients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0].text;
    return {
      isError: Boolean(res.isError),
      text,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      json: res.isError ? null : (JSON.parse(text) as any),
    };
  };
}

function post(headers: Record<string, string> = {}, path = '/mcp') {
  return new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
  });
}

async function firstTransactionId() {
  const { data } = (await api.runQuery(
    api.q('transactions').select(['id']),
  )) as { data: Array<{ id: string }> };
  return data[0].id;
}

afterEach(async () => {
  await stop();
});

afterAll(async () => {
  await fixture?.cleanup();
});

describe('API tokens come from a token file', () => {
  it('A valid token reads', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    await start({
      apiTokensFile: tokens.path,
      grantsFile: grantsFile([READ_ALL]),
    });
    const call = await connect(token);
    expect((await call('list_accounts')).isError).toBe(false);
  });

  it('An unknown token', async () => {
    const tokens = tokensFile([
      { id: 'kiro-1', token: newToken(), client: 'token:kiro' },
    ]);
    await start({
      apiTokensFile: tokens.path,
      rate: {
        perEndpoint: 2,
        perClient: 1000,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    const bad = { authorization: `Bearer ${newToken()}` };
    expect(await post(bad)).toBe(401);
    expect(await post(bad)).toBe(401);
    // It counts against the source limit, as any unauthenticated request does.
    expect(await post(bad)).toBe(429);
  });

  it('Without a token file no API token is accepted', async () => {
    await start();
    expect(await post({ authorization: `Bearer ${newToken()}` })).toBe(401);
  });
});

describe('The token file is re-read and holds only digests', () => {
  it('A revoked token', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    await start({ apiTokensFile: tokens.path });
    const headers = { authorization: `Bearer ${token}` };
    expect(await post(headers)).not.toBe(401);
    tokens.write([]);
    expect(await post(headers)).toBe(401);
  });

  it('An expired token', async () => {
    const old = newToken();
    const live = newToken();
    const tokens = tokensFile([
      { id: 'old-1', token: old, client: 'token:kiro', days: -1 },
      { id: 'live-1', token: live, client: 'token:kiro' },
    ]);
    await start({ apiTokensFile: tokens.path });
    expect(await post({ authorization: `Bearer ${old}` })).toBe(401);
    expect(records.filter(r => r.reason === 'token-expired')).toEqual([
      expect.objectContaining({ event: 'refused', token_id: 'old-1' }),
    ]);
    expect(await post({ authorization: `Bearer ${live}` })).not.toBe(401);
  });
});

describe('API tokens fail closed', () => {
  it('A missing file', async () => {
    await start({ apiTokensFile: join(tmpdir(), 'no-such-tokens.json') });
    expect(await post({ authorization: `Bearer ${newToken()}` })).toBe(401);
    expect(await post({ authorization: `Bearer ${newToken()}` })).toBe(401);
    const reasons = records.filter(r => r.event === 'api_tokens');
    expect(reasons).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/missing/) }),
    ]);
    expect(await post({ authorization: 'Bearer oauth-ok' })).not.toBe(401);
  });

  it('Wrong ownership or mode', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    await start({ apiTokensFile: tokens.path }, { tokenOwnerUid: UID + 1 });
    expect(await post({ authorization: `Bearer ${token}` })).toBe(401);
  });
});

describe('An API token acts as the allowed account through its own client', () => {
  it('A write without a grant', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    await start({
      apiTokensFile: tokens.path,
      grantsFile: grantsFile([READ_ALL]),
    });
    const call = await connect(token);
    const res = await call('write_update_transactions', {
      updates: [{ id: await firstTransactionId(), notes: 'nope' }],
    });
    expect(res.text).toMatch(/missing transactions:write/);
  });

  it('A write with an exact grant', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-w', token, client: 'token:kiro' }]);
    await start({
      apiTokensFile: tokens.path,
      grantsFile: grantsFile([
        READ_ALL,
        {
          subject: ACCOUNT,
          client: 'token:kiro',
          scopes: ['budget:read', 'transactions:write'],
        },
      ]),
    });
    const call = await connect(token);
    const res = await call('write_update_transactions', {
      updates: [{ id: await firstTransactionId(), notes: 'by token' }],
    });
    expect(res.isError).toBe(false);
    const audit = readFileSync(AUDIT, 'utf8');
    const mine = audit
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
      .filter(l => l.token_id === 'kiro-w');
    expect(mine.map(l => l.phase)).toEqual(['attempt', 'outcome']);
    for (const line of mine) {
      expect(line).toMatchObject({ subject: ACCOUNT, token_id: 'kiro-w' });
    }
    expect(audit).not.toContain(token);
    expect(audit).not.toContain(digest(token));
  });

  it('An audit line names its API token on a refusal', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-r', token, client: 'token:kiro' }]);
    await start({
      apiTokensFile: tokens.path,
      grantsFile: grantsFile([READ_ALL]),
    });
    const call = await connect(token);
    await call('write_create_category_group', { name: 'X' });
    const refused = readFileSync(AUDIT, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l))
      .filter(l => l.token_id === 'kiro-r');
    expect(refused).toEqual([
      expect.objectContaining({ phase: 'refused', subject: ACCOUNT }),
    ]);
  });
});

describe('Each token client has its own rate limit', () => {
  it('One client over its limit', async () => {
    const a = newToken();
    const b = newToken();
    const tokens = tokensFile([
      { id: 'a-1', token: a, client: 'token:a' },
      { id: 'b-1', token: b, client: 'token:b' },
    ]);
    await start({
      apiTokensFile: tokens.path,
      rate: {
        perEndpoint: 1000,
        perClient: 2,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    const statuses = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(await post({ authorization: `Bearer ${a}` }));
    }
    expect(statuses[2]).toBe(429);
    expect(await post({ authorization: `Bearer ${b}` })).not.toBe(429);
    expect(await post({ authorization: 'Bearer oauth-ok' })).not.toBe(429);
  });

  it('A valid token skips the source counter', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'a-1', token, client: 'token:a' }]);
    await start({
      apiTokensFile: tokens.path,
      rate: {
        perEndpoint: 1,
        perClient: 1000,
        perPrefix: 1000,
        windowMs: 60_000,
      },
    });
    for (let i = 0; i < 3; i++) {
      expect(await post({ authorization: `Bearer ${token}` })).not.toBe(429);
    }
  });
});

describe('An API token sees its own expiry', () => {
  it('A token caller', async () => {
    const token = newToken();
    const tokens = tokensFile([
      { id: 'kiro-1', token, client: 'token:kiro', days: 90 },
    ]);
    await start({ apiTokensFile: tokens.path });
    const expires = JSON.parse(readFileSync(tokens.path, 'utf8')).tokens[0]
      .expires_at;
    const call = await connect(token);
    const res = await call('get_sync_status');
    expect(res.json.token_expires_at).toBe(expires);
    expect(res.text).not.toContain(token);
    expect(res.text).not.toContain(digest(token));
  });

  it('An OAuth caller', async () => {
    const tokens = tokensFile([
      { id: 'kiro-1', token: newToken(), client: 'token:kiro' },
    ]);
    await start({ apiTokensFile: tokens.path });
    const call = await connect('oauth-ok');
    const res = await call('get_sync_status');
    expect(res.json).not.toHaveProperty('token_expires_at');
  });
});

describe('Authenticated with OAuth', () => {
  it('A token in the query string', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    await start({ apiTokensFile: tokens.path });
    expect(await post({}, `/mcp?access_token=${token}`)).toBe(401);
    expect(await post({}, `/mcp?token=${token}`)).toBe(401);
  });
});

describe('Short-lived, revocable tokens', () => {
  it('Rotating the signing key leaves API tokens', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    const base = config();
    await start({ apiTokensFile: tokens.path });
    expect(await post({ authorization: `Bearer ${token}` })).not.toBe(401);
    await stop();
    await start({
      apiTokensFile: tokens.path,
      oauth: {
        ...base.oauth,
        signingKey: 'rotated-signing-key-0123456789abcdef',
      },
    });
    expect(await post({ authorization: `Bearer ${token}` })).not.toBe(401);
  });
});

describe('Access is recorded without data', () => {
  it('A token call is recorded', async () => {
    const token = newToken();
    const tokens = tokensFile([{ id: 'kiro-1', token, client: 'token:kiro' }]);
    await start({
      apiTokensFile: tokens.path,
      grantsFile: grantsFile([READ_ALL]),
    });
    const call = await connect(token);
    await call('list_payees');
    expect(records.find(r => r.event === 'tool_call')).toMatchObject({
      tool: 'list_payees',
      client: 'token:kiro',
      token_id: 'kiro-1',
      subject: ACCOUNT,
    });
    const logged = JSON.stringify(records);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(digest(token));
  });
});

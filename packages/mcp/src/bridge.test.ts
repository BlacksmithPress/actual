import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { loadAttachDirs } from './attach-file';
import { loadBridgeConfig, runBridge } from './bridge';
import type { BridgeConfig } from './bridge';
import { DEFAULT_LIMITS } from './limits';
import { createRemoteHttpServer } from './remote';

const TOKEN = `amcp_${'a1-_'.repeat(10)}abc`;
const BODY = 'response-body-that-must-not-leak';

type Json = Record<string, any>; // eslint-disable-line typescript/no-explicit-any
type Seen = { url: string; headers: http.IncomingHttpHeaders; body: string };
/** What the fake hosted entry does with one POST. */
type Act = (seen: Seen, res: http.ServerResponse) => void;
const ignore = () => undefined;

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function listen(server: net.Server) {
  const sockets = new Set<net.Socket>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', ignore);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

function handler(acts: Act[], seen: Seen[]): http.RequestListener {
  return (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const request = { url: req.url ?? '', headers: req.headers, body };
      seen.push(request);
      const act = acts.length > 1 ? acts.shift() : acts[0];
      act?.(request, res);
    });
  };
}

/** Each request takes the next act; the last one repeats. */
async function fake(...acts: Act[]) {
  const seen: Seen[] = [];
  const queue = acts.length ? acts : [ok];
  const port = await listen(http.createServer(handler(queue, seen)));
  return { url: `http://127.0.0.1:${port}/mcp`, seen, acts: queue };
}

const TOOLS = [
  { name: 'list_accounts', annotations: { readOnlyHint: true } },
  { name: 'write_set_budget_amount', annotations: { readOnlyHint: false } },
  { name: 'write_undo', annotations: { readOnlyHint: true } },
  { name: 'sync_budget', annotations: {} },
];

function reply(message: Json): Json {
  const result =
    message.method === 'tools/list'
      ? { tools: TOOLS }
      : message.method === 'initialize'
        ? { protocolVersion: '2025-06-18' }
        : { content: [{ type: 'text', text: 'fine' }] };
  return { jsonrpc: '2.0', id: message.id, result };
}

const json = (res: http.ServerResponse, body: unknown) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const ok: Act = (seen, res) => {
  const message = JSON.parse(seen.body);
  const list = Array.isArray(message) ? message : [message];
  const requests = list.filter(m => m.id !== undefined);
  if (!requests.length) return void res.writeHead(202).end();
  const replies = requests.map(reply);
  json(res, Array.isArray(message) ? replies : replies[0]);
};
const status =
  (code: number, headers: Record<string, string> = {}): Act =>
  (_, res) =>
    void res.writeHead(code, headers).end(BODY);
const drop: Act = (_, res) => void res.socket?.destroy();
const hang: Act = ignore;

function bridge(url: string, over: Partial<BridgeConfig> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors: string[] = [];
  const lines: string[] = [];
  const waiting: Array<(line: string) => void> = [];
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      lines.push(line);
      waiting.shift()?.(line);
    }
  });
  const config = {
    ...loadBridgeConfig({ ACTUAL_MCP_URL: url, ACTUAL_MCP_TOKEN: TOKEN }),
    ...over,
  };
  const done = runBridge(config, input, output, line => errors.push(line));
  let id = 0;
  const raw = (line: string) => {
    const next = new Promise<string>(resolve => waiting.push(resolve));
    input.write(`${line}\n`);
    return next;
  };
  const request = async (method: string, params?: Json): Promise<Json> =>
    JSON.parse(
      await raw(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })),
    );
  const call = (name: string) => request('tools/call', { name, arguments: {} });
  return { input, done, lines, errors, raw, request, call };
}

/** The text of an error the bridge made for a tool call. */
function toolError(answer: Json) {
  expect(answer.result.isError).toBe(true);
  return answer.result.content[0].text as string;
}

const message = (id: number, name: string) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: {} },
});

describe("The bridge's target and token", () => {
  const load = (env: Record<string, string>) => () =>
    loadBridgeConfig({ ACTUAL_MCP_TOKEN: TOKEN, ...env });

  it('A plain http URL', () => {
    expect(load({ ACTUAL_MCP_URL: 'http://mcp.example.com/mcp' })).toThrowError(
      'ACTUAL_MCP_URL',
    );
  });

  it('Loopback for tests', () => {
    for (const host of ['127.0.0.1:3000', '[::1]:3000', 'localhost']) {
      expect(load({ ACTUAL_MCP_URL: `http://${host}/mcp` })).not.toThrow();
    }
    expect(
      load({ ACTUAL_MCP_URL: 'https://mcp.example.com/mcp' }),
    ).not.toThrow();
  });

  it('refuses userinfo, a query, other schemes and no URL', () => {
    for (const url of [
      'https://user@mcp.example.com/mcp',
      'https://:pw@mcp.example.com/mcp',
      'https://mcp.example.com/mcp?token=1',
      'https://mcp.example.com/mcp?',
      'ftp://127.0.0.1/mcp',
      'nonsense',
      '',
    ]) {
      expect(load({ ACTUAL_MCP_URL: url })).toThrow();
    }
  });

  it('A missing token', () => {
    const url = 'https://mcp.example.com/mcp';
    for (const token of ['', `${TOKEN}x`, TOKEN.slice(1), 'Bearer abc']) {
      let thrown = '';
      try {
        loadBridgeConfig({ ACTUAL_MCP_URL: url, ACTUAL_MCP_TOKEN: token });
      } catch (error) {
        thrown = (error as Error).message;
      }
      expect(thrown).toContain('ACTUAL_MCP_TOKEN');
      if (token) expect(thrown).not.toContain(token);
    }
  });

  it('Certificate checks turned off', () => {
    expect(
      load({
        ACTUAL_MCP_URL: 'https://mcp.example.com/mcp',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
      }),
    ).toThrowError('NODE_TLS_REJECT_UNAUTHORIZED');
    expect(
      load({
        ACTUAL_MCP_URL: 'http://127.0.0.1/mcp',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
      }),
    ).not.toThrow();
  });

  it('A bridge timeout out of range', () => {
    const url = 'https://mcp.example.com/mcp';
    for (const value of ['30', '121', '35.5', 'x', '', '-40']) {
      expect(
        load({ ACTUAL_MCP_URL: url, ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS: value }),
      ).toThrowError('ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS');
    }
    expect(load({ ACTUAL_MCP_URL: url })().timeoutMs).toBe(35_000);
    for (const value of [31, 120]) {
      expect(
        load({
          ACTUAL_MCP_URL: url,
          ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS: String(value),
        })().timeoutMs,
      ).toBe(value * 1000);
    }
  });

  it('refuses a proxy that is not http or https', () => {
    expect(
      load({
        ACTUAL_MCP_URL: 'https://mcp.example.com/mcp',
        HTTPS_PROXY: 'socks5://127.0.0.1:1',
      }),
    ).toThrowError('HTTPS_PROXY');
  });
});

describe('The bridge relays to the hosted connector', () => {
  it('Listing and calling through the bridge', async () => {
    const target = await fake();
    const b = bridge(target.url);
    await b.request('initialize', {});
    // U+2028 is legal inside a JSON string and must not split a line.
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 'x',
      method: 'tools/call',
      params: { name: 'list_accounts', arguments: { q: 'a\u2028b' } },
    });
    expect(JSON.parse(await b.raw(line))).toEqual(reply({ id: 'x' }));
    expect(target.seen[1].body).toBe(line);
    expect(target.seen[1].headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    });
    expect(target.seen[1].url).toBe('/mcp');
  });

  it('speaks to the real hosted entry', async () => {
    const server = createRemoteHttpServer(
      {
        secrets: [],
        listen: { host: '127.0.0.1', port: 0 },
        allowedHosts: ['127.0.0.1'],
        allowedOrigins: [],
        limits: DEFAULT_LIMITS,
        auditLog: join(tmpdir(), 'actual-mcp-bridge-test.jsonl'),
        rate: {
          perEndpoint: 100,
          perClient: 100,
          perPrefix: 100,
          windowMs: 60_000,
        },
      } as unknown as Parameters<typeof createRemoteHttpServer>[0],
      { log: ignore },
    );
    const b = bridge(`http://127.0.0.1:${await listen(server)}/mcp`);
    const init = await b.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    });
    expect(init.result.serverInfo).toBeDefined();
    b.input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const list = await b.request('tools/list');
    expect(list.result.tools.map((t: Json) => t.name)).toContain(
      'list_accounts',
    );
    expect(b.errors).toEqual([]);
  });

  it('Nothing stored on the Mac', () => {
    for (const file of ['bridge.ts', 'bridge-index.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).not.toMatch(/@actual-app|'(node:)?fs|\.listen\(/);
    }
  });

  it('answers a line that is not JSON-RPC without echoing it', async () => {
    const target = await fake();
    const b = bridge(target.url);
    for (const [line, code] of [
      [`{oops ${TOKEN}`, -32700],
      ['{"id":1}', -32600],
      ['[]', -32600],
    ] as const) {
      const answer = await b.raw(line);
      expect(JSON.parse(answer).error.code).toBe(code);
      expect(answer).not.toContain(TOKEN);
    }
    expect(target.seen).toHaveLength(0);
  });

  it('says nothing for a notification, delivered or not', async () => {
    const target = await fake(status(500));
    const b = bridge(target.url);
    b.input.end('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await b.done;
    expect(target.seen).toHaveLength(1);
    expect(b.lines).toEqual([]);
    expect(b.errors).toHaveLength(1);
    expect(b.errors[0]).not.toContain(BODY);
  });

  it('finishes requests in flight when stdin ends', async () => {
    const target = await fake((seen, res) => setTimeout(ok, 50, seen, res));
    const b = bridge(target.url);
    b.input.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    await b.done;
    expect(b.lines).toHaveLength(1);
  });
});

describe('The bridge sends its token only over verified TLS', () => {
  let cert: { key: string; cert: string };

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'actual-mcp-bridge-tls-'));
    const key = join(dir, 'key.pem');
    const pem = join(dir, 'cert.pem');
    // Made per run, so no private key is committed.
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
        ...['-keyout', key, '-out', pem, '-subj', '/CN=mcp.test'],
        ...['-addext', 'subjectAltName=DNS:mcp.test,DNS:localhost'],
      ],
      { stdio: 'ignore' },
    );
    cert = { key: readFileSync(key, 'utf8'), cert: readFileSync(pem, 'utf8') };
  });

  /** An HTTPS target behind a CONNECT proxy that sends every tunnel to it. */
  async function tunnelled(connectStatus = 200, secure = false) {
    const seen: Seen[] = [];
    const port = await listen(https.createServer(cert, handler([ok], seen)));
    const connects: Array<{ target: string; auth: string | undefined }> = [];
    const proxy = secure ? https.createServer(cert) : http.createServer();
    proxy.on('connect', (req, client: net.Socket) => {
      connects.push({
        target: req.url ?? '',
        auth: req.headers['proxy-authorization'],
      });
      client.on('error', ignore);
      if (connectStatus !== 200) {
        return client.end(`HTTP/1.1 ${connectStatus} No\r\n\r\n`);
      }
      const upstream = net.connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(client).pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
      closers.push(() => upstream.destroy());
    });
    const proxyPort = await listen(proxy);
    return { seen, connects, port, proxyPort };
  }

  const through = (proxyPort: number, host = 'mcp.test') =>
    loadBridgeConfig({
      ACTUAL_MCP_URL: `https://${host}/mcp`,
      ACTUAL_MCP_TOKEN: TOKEN,
      HTTPS_PROXY: `http://u:p@127.0.0.1:${proxyPort}`,
    });

  it('A proxy', async () => {
    const t = await tunnelled();
    const b = bridge('http://127.0.0.1/mcp', {
      ...through(t.proxyPort),
      ca: cert.cert,
    });
    expect((await b.request('ping')).result).toBeDefined();
    expect(t.connects).toEqual([
      {
        target: 'mcp.test:443',
        auth: `Basic ${Buffer.from('u:p').toString('base64')}`,
      },
    ]);
    expect(t.seen[0].headers.host).toBe('mcp.test');
    expect(t.seen[0].headers['proxy-authorization']).toBeUndefined();
  });

  it('tunnels through an https proxy', async () => {
    const t = await tunnelled(200, true);
    const b = bridge('http://127.0.0.1/mcp', {
      ...through(t.proxyPort),
      proxy: new URL(`https://localhost:${t.proxyPort}`),
      ca: cert.cert,
    });
    expect((await b.request('ping')).result).toBeDefined();
    expect(t.connects.map(c => c.target)).toEqual(['mcp.test:443']);
  });

  it('A proxy is bypassed for loopback and NO_PROXY hosts', () => {
    const env = {
      ACTUAL_MCP_TOKEN: TOKEN,
      https_proxy: 'http://127.0.0.1:1',
      NO_PROXY: 'other.test, .example.com',
    };
    for (const url of [
      'http://127.0.0.1:2/mcp',
      'https://localhost/mcp',
      'https://mcp.example.com/mcp',
    ]) {
      expect(
        loadBridgeConfig({ ...env, ACTUAL_MCP_URL: url }).proxy,
      ).toBeUndefined();
    }
    expect(
      loadBridgeConfig({ ...env, ACTUAL_MCP_URL: 'https://mcp.test/mcp' })
        .proxy,
    ).toBeDefined();
  });

  it.each([
    ['a self-signed certificate', 'mcp.test', false],
    ['a certificate for another host', 'other.test', true],
  ])('A certificate for another host: %s', async (_, host, trusted) => {
    const t = await tunnelled();
    const b = bridge('http://127.0.0.1/mcp', {
      ...through(t.proxyPort, host),
      ca: trusted ? cert.cert : undefined,
    });
    const text = toolError(await b.call('write_set_budget_amount'));
    expect(text).toMatch(
      /^write_set_budget_amount: category=unreachable retryable=true /,
    );
    expect(t.connects).toHaveLength(1);
    expect(t.seen).toHaveLength(0);
  });

  it('verifies a direct https target too', async () => {
    const seen: Seen[] = [];
    const port = await listen(https.createServer(cert, handler([ok], seen)));
    const b = bridge(`https://127.0.0.1:${port}/mcp`, { ca: cert.cert });
    expect(toolError(await b.call('list_accounts'))).toContain(
      'category=unreachable retryable=true',
    );
    expect(seen).toHaveLength(0);
  });

  it('sends nothing when the proxy refuses the tunnel', async () => {
    const t = await tunnelled(407);
    const b = bridge('http://127.0.0.1/mcp', through(t.proxyPort));
    expect(toolError(await b.call('write_set_budget_amount'))).toContain(
      'category=unreachable retryable=true',
    );
    expect(t.seen).toHaveLength(0);
  });
});

describe('The bridge never shows its token', () => {
  it('stdout stays JSON-RPC', async () => {
    const target = await fake(status(401), hang, status(500), ok);
    const b = bridge(target.url, { timeoutMs: 100 });
    await b.call('list_accounts');
    await b.call('list_accounts');
    await b.call('write_set_budget_amount');
    await b.request('ping');
    expect(b.lines).toHaveLength(4);
    for (const line of b.lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
    const all = [...b.lines, ...b.errors].join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(BODY);
  });
});

describe('The bridge follows no redirect', () => {
  it.each([301, 302, 307, 308])('A redirect (%i)', async code => {
    const other = await fake();
    for (const location of [other.url, '/elsewhere']) {
      const target = await fake(status(code, { location }), ok);
      const b = bridge(target.url);
      expect(toolError(await b.call('list_accounts'))).toMatch(
        /^list_accounts: category=refused retryable=false /,
      );
      expect(target.seen).toHaveLength(1);
    }
    expect(other.seen).toHaveLength(0);
  });
});

describe('The bridge waits longer than the hosted entry', () => {
  it('The hosted entry times out a started write', async () => {
    const text =
      'write_set_budget_amount: category=timeout retryable=false write_id=w1';
    const hosted = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text }] },
    });
    const target = await fake((_, res) => setTimeout(json, 50, res, hosted));
    const b = bridge(target.url, { timeoutMs: 1000 });
    expect(
      await b.raw(JSON.stringify(message(1, 'write_set_budget_amount'))),
    ).toBe(hosted);
  });
});

describe("The bridge's errors say whether to retry", () => {
  it.each([
    ['refused', 'http://127.0.0.1:1/mcp'],
    ['unresolved', 'https://no-such-host.invalid/mcp'],
  ])('The host is unreachable: %s', async (_, url) => {
    const b = bridge(url);
    expect(toolError(await b.call('write_set_budget_amount'))).toMatch(
      /^write_set_budget_amount: category=unreachable retryable=true /,
    );
    const answer = await b.request('tools/list');
    expect(answer.error.message).toMatch(
      /^tools\/list: category=unreachable retryable=true /,
    );
  });

  it.each([
    [429, 'category=refused retryable=true rate limited; retry later'],
    [401, 'category=session_expired retryable=false token revoked or expired'],
    [403, 'category=refused retryable=false'],
    [404, 'category=refused retryable=false'],
  ])('HTTP %i is answered once', async (code, expected) => {
    const target = await fake(status(code), ok);
    const b = bridge(target.url);
    const text = toolError(await b.call('list_accounts'));
    expect(text).toContain(`list_accounts: ${expected}`);
    expect(text).not.toContain(BODY);
    expect(target.seen).toHaveLength(1);
  });

  it('answers every request of a failed batch in a batch', async () => {
    const target = await fake(status(401));
    const b = bridge(target.url);
    const answer = JSON.parse(
      await b.raw(
        JSON.stringify([
          message(1, 'list_accounts'),
          { jsonrpc: '2.0', method: 'notifications/x' },
          { jsonrpc: '2.0', id: 2, method: 'ping' },
        ]),
      ),
    );
    expect(answer.map((a: Json) => a.id)).toEqual([1, 2]);
    expect(toolError(answer[0])).toContain('category=session_expired');
    expect(answer[1].error.message).toContain('ping: category=session_expired');
  });
});

describe('A possibly started write is never retryable', () => {
  async function listed(...acts: Act[]) {
    const target = await fake(ok);
    const b = bridge(target.url, { timeoutMs: 150 });
    await b.request('tools/list');
    target.acts.splice(0, 1, ...acts);
    target.seen.length = 0;
    return { ...b, seen: target.seen };
  }
  const unknown = (category: string) =>
    new RegExp(
      `category=${category} retryable=false .*outcome is unknown.*list_writes`,
    );

  it('A read with no answer', async () => {
    const b = await listed(hang);
    expect(toolError(await b.call('list_accounts'))).toContain(
      'list_accounts: category=timeout retryable=true',
    );
    expect(b.seen).toHaveLength(1);
  });

  it('A write with no answer', async () => {
    const b = await listed(hang);
    expect(toolError(await b.call('write_set_budget_amount'))).toMatch(
      unknown('timeout'),
    );
    expect(b.seen).toHaveLength(1);
  });

  it.each([500, 502, 504])('A %i on a write', async code => {
    const b = await listed(status(code), ok);
    expect(toolError(await b.call('write_set_budget_amount'))).toMatch(
      unknown('unreachable'),
    );
    expect(b.seen).toHaveLength(1);
  });

  it.each<[string, Act]>([
    ['an empty 202', status(202)],
    ['a body that is not JSON', (_, res) => json(res, BODY)],
    ['an answer to another id', (_, res) => json(res, reply({ id: 999 }))],
    [
      'a truncated body',
      (_, res) => {
        res.writeHead(200, { 'content-length': '100' });
        res.write('{"jsonrpc"', () => res.socket?.destroy());
      },
    ],
  ])('treats %s as a lost answer', async (_, act) => {
    const b = await listed(act);
    const text = toolError(await b.call('write_set_budget_amount'));
    expect(text).toMatch(unknown('unreachable'));
    expect(text).not.toContain(BODY);
    expect(b.seen).toHaveLength(1);
  });

  describe('The bridge retries only reads', () => {
    it('A dropped read', async () => {
      const b = await listed(drop, ok);
      expect((await b.call('list_accounts')).result.isError).toBeUndefined();
      expect(b.seen).toHaveLength(2);
    });

    it.each<[string, Act]>([
      ['drops', drop],
      ['5xx', status(503)],
    ])('resends a read once only (%s)', async (_, act) => {
      const b = await listed(act);
      expect(toolError(await b.call('list_accounts'))).toContain(
        'category=unreachable retryable=true',
      );
      expect(b.seen).toHaveLength(2);
    });

    it.each(['write_set_budget_amount', 'write_undo', 'sync_budget', 'nope'])(
      'A dropped write: %s',
      async name => {
        const b = await listed(drop, ok);
        expect(toolError(await b.call(name))).toMatch(unknown('unreachable'));
        expect(b.seen).toHaveLength(1);
      },
    );

    it('A call before any tool list', async () => {
      const target = await fake(drop, ok);
      const b = bridge(target.url);
      expect(toolError(await b.call('list_accounts'))).toMatch(
        unknown('unreachable'),
      );
      expect(target.seen).toHaveLength(1);
    });

    it.each(['initialize', 'ping', 'tools/list'])(
      'resends %s',
      async method => {
        const target = await fake(drop, ok);
        const b = bridge(target.url);
        expect((await b.request(method)).result).toBeDefined();
        expect(target.seen).toHaveLength(2);
      },
    );

    it('A mixed batch', async () => {
      const b = await listed(drop, ok);
      await b.raw(
        JSON.stringify([
          message(7, 'list_accounts'),
          message(8, 'write_set_budget_amount'),
        ]),
      );
      expect(b.seen).toHaveLength(1);
    });

    it('resends a batch of reads', async () => {
      const b = await listed(drop, ok);
      const answer = JSON.parse(
        await b.raw(
          JSON.stringify([
            message(7, 'list_accounts'),
            { jsonrpc: '2.0', id: 8, method: 'ping' },
          ]),
        ),
      );
      expect(answer).toHaveLength(2);
      expect(b.seen).toHaveLength(2);
    });

    it('The limit covers the one retry', async () => {
      const b = await listed(
        (_, res) => setTimeout(() => res.socket?.destroy(), 100),
        hang,
      );
      const started = Date.now();
      expect(toolError(await b.call('list_accounts'))).toContain(
        'category=timeout retryable=true',
      );
      expect(Date.now() - started).toBeLessThan(240);
      expect(b.seen).toHaveLength(2);
    });
  });
});

describe('The bridge reads an attach path', () => {
  const PDF = Buffer.from('%PDF-1.7\nsynthetic receipt\n');
  let folder: string;
  beforeEach(() => {
    folder = realpathSync(
      mkdtempSync(join(tmpdir(), 'actual-bridge-receipts-')),
    );
    writeFileSync(join(folder, 'a.pdf'), PDF);
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const withFolder = (url: string, over: Partial<BridgeConfig> = {}) =>
    bridge(url, {
      attach: {
        maxBytes: 10 * 1024 * 1024,
        dirs: loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: folder }),
      },
      ...over,
    });
  const attach = (args: Json, id = 1) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'write_attach_document', arguments: args },
  });

  it('A local path against the hosted connector: bytes and name are sent, never the path', async () => {
    const target = await fake();
    const b = withFolder(target.url);
    const answer = JSON.parse(
      await b.raw(
        JSON.stringify(
          attach({ transaction_id: 't', path: join(folder, 'a.pdf') }),
        ),
      ),
    );
    expect(answer.result.isError).toBeUndefined();
    expect(target.seen).toHaveLength(1);
    const sent = JSON.parse(target.seen[0].body);
    expect(sent.params.arguments).toEqual({
      transaction_id: 't',
      file_base64: PDF.toString('base64'),
      name: 'a.pdf',
    });
    expect(target.seen[0].body).not.toContain(folder);
  });

  it('keeps a name the client gave', async () => {
    const target = await fake();
    const b = withFolder(target.url);
    await b.raw(
      JSON.stringify(
        attach({
          transaction_id: 't',
          path: join(folder, 'a.pdf'),
          name: 'r.pdf',
        }),
      ),
    );
    expect(JSON.parse(target.seen[0].body).params.arguments.name).toBe('r.pdf');
  });

  it('A token without the write scope: the hosted refusal reaches the client', async () => {
    const target = await fake(status(413));
    const b = withFolder(target.url);
    const text = toolError(
      JSON.parse(
        await b.raw(
          JSON.stringify(
            attach({ transaction_id: 't', path: join(folder, 'a.pdf') }),
          ),
        ),
      ),
    );
    expect(text).toMatch(
      /^write_attach_document: category=refused retryable=false /,
    );
    expect(target.seen).toHaveLength(1);
  });

  it('A slow upload: a call carrying a file waits past the usual bound', async () => {
    const target = await fake((seen, res) => setTimeout(ok, 1500, seen, res));
    const b = withFolder(target.url, { timeoutMs: 1000 });
    const answer = JSON.parse(
      await b.raw(
        JSON.stringify(
          attach({ transaction_id: 't', path: join(folder, 'a.pdf') }),
        ),
      ),
    );
    expect(answer.result.isError).toBeUndefined();
  });
});

describe('The bridge refuses an attach path itself', () => {
  let folder: string;
  beforeEach(() => {
    folder = realpathSync(
      mkdtempSync(join(tmpdir(), 'actual-bridge-receipts-')),
    );
    writeFileSync(join(folder, 'a.pdf'), '%PDF-1.7\n');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const attach = (args: Json, id = 1) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'write_attach_document', arguments: args },
  });
  const REFUSED = /^write_attach_document: category=refused retryable=false /;

  it('A refused path, both inputs, or no folder listed: answered here, nothing sent', async () => {
    const target = await fake();
    const listed = {
      attach: {
        maxBytes: 1024 * 1024,
        dirs: loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: folder }),
      },
    };
    const cases: Array<[Partial<BridgeConfig>, Json]> = [
      [listed, { transaction_id: 't', path: '/etc/hosts' }],
      [
        listed,
        {
          transaction_id: 't',
          path: join(folder, 'a.pdf'),
          file_base64: 'JVBE',
        },
      ],
      [{}, { transaction_id: 't', path: join(folder, 'a.pdf') }],
    ];
    for (const [over, args] of cases) {
      const b = bridge(target.url, over);
      const text = toolError(
        JSON.parse(await b.raw(JSON.stringify(attach(args)))),
      );
      expect(text).toMatch(REFUSED);
      expect(text).not.toContain(folder);
    }
    expect(target.seen).toEqual([]);
  });

  it('A path in a batch: every request refused, nothing sent', async () => {
    const target = await fake();
    const b = bridge(target.url, {
      attach: {
        maxBytes: 1024 * 1024,
        dirs: loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: folder }),
      },
    });
    const answers = JSON.parse(
      await b.raw(
        JSON.stringify([
          attach({ transaction_id: 't', path: join(folder, 'a.pdf') }),
          message(2, 'list_accounts'),
        ]),
      ),
    );
    expect(answers).toHaveLength(2);
    expect(toolError(answers[0])).toMatch(REFUSED);
    expect(toolError(answers[1])).toMatch(
      /^list_accounts: category=refused retryable=false /,
    );
    expect(target.seen).toEqual([]);
  });

  it('starts only with valid attach settings', () => {
    const env = {
      ACTUAL_MCP_URL: 'http://127.0.0.1:1/mcp',
      ACTUAL_MCP_TOKEN: TOKEN,
    };
    expect(
      loadBridgeConfig({ ...env, ACTUAL_MCP_ATTACH_DIRS: folder }).attach?.dirs,
    ).toHaveLength(1);
    expect(() =>
      loadBridgeConfig({ ...env, ACTUAL_MCP_ATTACH_DIRS: 'relative' }),
    ).toThrow(/^ACTUAL_MCP_ATTACH_DIRS /);
    expect(() =>
      loadBridgeConfig({ ...env, ACTUAL_MCP_ATTACH_MAX_MB: '99' }),
    ).toThrow(/^ACTUAL_MCP_ATTACH_MAX_MB /);
  });
});

describe('The bridge reports a refused body', () => {
  it.each([
    [408, 'category=refused retryable=true'],
    [413, 'category=refused retryable=false'],
  ])('HTTP %i', async (code, expected) => {
    const target = await fake(status(code));
    const b = bridge(target.url);
    expect(toolError(await b.call('write_attach_document'))).toContain(
      `write_attach_document: ${expected}`,
    );
  });

  it('Refused mid-upload: a 429 before the whole file is sent is retryable, not unknown', async () => {
    const folder = realpathSync(
      mkdtempSync(join(tmpdir(), 'actual-bridge-receipts-')),
    );
    const big = Buffer.alloc(8 * 1024 * 1024, 0x20);
    Buffer.from('%PDF-1.7\n').copy(big);
    writeFileSync(join(folder, 'big.pdf'), big);
    let received = 0;
    let total = 0;
    // Answers on the headers, then reads and drops the rest, as the hosted entry does
    const port = await listen(
      http.createServer((req, res) => {
        total = Number(req.headers['content-length']);
        req.on('data', (c: Buffer) => (received += c.length));
        res.writeHead(429, { connection: 'close' }).end();
        req.socket.destroySoon = () => void req.socket.end();
      }),
    );
    const b = bridge(`http://127.0.0.1:${port}/mcp`, {
      attach: {
        maxBytes: 10 * 1024 * 1024,
        dirs: loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: folder }),
      },
    });
    const text = toolError(
      JSON.parse(
        await b.raw(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'write_attach_document',
              arguments: { transaction_id: 't', path: join(folder, 'big.pdf') },
            },
          }),
        ),
      ),
    );
    expect(text).toMatch(
      /^write_attach_document: category=refused retryable=true /,
    );
    expect(received).toBeLessThan(total);
    rmSync(folder, { recursive: true, force: true });
  });
});

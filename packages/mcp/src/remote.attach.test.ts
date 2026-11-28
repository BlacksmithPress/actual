import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import http from 'http';
import type { IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';

import { startAttachmentServer } from './attachment-server';
import { buildFixtureBudget } from './fixture';
import { DEFAULT_LIMITS } from './limits';
import { createRemoteHttpServer } from './remote';
import type { RemoteConfig } from './remote-config';

const ACCOUNT = 'auth0|assistant';
const MB = 1024 * 1024;
const PDF = Buffer.from('%PDF-1.7\nsynthetic receipt\n');
const AUDIT = join(
  mkdtempSync(join(tmpdir(), 'actual-mcp-attach-audit-')),
  'audit.jsonl',
);

function grantsFile() {
  const dir = join(mkdtempSync(join(tmpdir(), 'actual-mcp-grants-')), 'g');
  mkdirSync(dir);
  const path = join(dir, 'grants.json');
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      grants: [
        { subject: ACCOUNT, client: 'reader', scopes: ['budget:read'] },
        // Writes go only to named clients
        ...['writer', 'w1', 'w2', 'w3'].map(client => ({
          subject: ACCOUNT,
          client,
          scopes: ['budget:read', 'transactions:write'],
        })),
      ],
    }),
  );
  chmodSync(path, 0o444);
  chmodSync(dir, 0o555);
  return path;
}

const GRANTS = grantsFile();

function config(over: Partial<RemoteConfig> = {}): RemoteConfig {
  return {
    serverUrl: 'http://127.0.0.1:1',
    password: 'pw',
    syncId: 'sync',
    dataDir: '/tmp/actual-mcp-remote-test',
    env: 'staging',
    writes: true,
    limits: DEFAULT_LIMITS,
    auditLog: AUDIT,
    toolTimeoutMs: 30_000,
    secrets: ['pw'],
    listen: { host: '127.0.0.1', port: 0 },
    allowedHosts: ['127.0.0.1'],
    allowedOrigins: [],
    syncIntervalMs: 300_000,
    rate: {
      perEndpoint: 1000,
      perClient: 1000,
      perPrefix: 1000,
      windowMs: 60_000,
    },
    grantsFile: GRANTS,
    attach: { maxBytes: 10 * MB, dirs: [], hosted: true },
    largeBodies: { maxConcurrent: 2, timeoutMs: 60_000 },
    oauth: {} as RemoteConfig['oauth'],
    ...over,
  };
}

/** `Bearer <client>` is client `<client>`. */
const authenticate = (req: IncomingMessage) => {
  const client = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  return client ? { clientId: client, subject: ACCOUNT } : null;
};

let attachServer: Awaited<ReturnType<typeof startAttachmentServer>>;
let fixture: Awaited<ReturnType<typeof buildFixtureBudget>>;
let server: http.Server;
let port: number;
let records: Array<Record<string, unknown>>;
const open = new Set<http.ClientRequest>();

beforeAll(async () => {
  attachServer = await startAttachmentServer();
  fixture = await buildFixtureBudget({ count: 1, serverURL: attachServer.url });
});

afterAll(async () => {
  await fixture.cleanup();
  await attachServer.close();
});

async function start(over: Partial<RemoteConfig> = {}) {
  vi.spyOn(api, 'sync').mockResolvedValue(undefined);
  records = [];
  server = createRemoteHttpServer(config(over), {
    authenticate,
    log: record => records.push(record),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const req of open) req.destroy();
  open.clear();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

const toolCall = (name: string, args: Record<string, unknown>, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

/**
 * Sends `body` (its full length declared) as `client`, but only its first
 * `sendBytes` unless all is to be sent; resolves with the status and body as
 * soon as the response arrives, whether or not the body was all sent.
 */
function send(
  client: string,
  body: Buffer,
  { sendBytes = body.length }: { sendBytes?: number } = {},
) {
  return new Promise<{ status: number; text: string; sentAll: boolean }>(
    (resolve, reject) => {
      let sent = 0;
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: {
          authorization: `Bearer ${client}`,
          'content-type': 'application/json',
          'content-length': body.length,
          accept: 'application/json, text/event-stream',
        },
      });
      open.add(req);
      req.on('response', res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => (text += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            text,
            sentAll: sent >= body.length,
          }),
        );
      });
      req.on('error', reject);
      const step = 256 * 1024;
      const pump = () => {
        while (sent < sendBytes) {
          const chunk = body.subarray(sent, Math.min(sent + step, sendBytes));
          sent += chunk.length;
          if (!req.write(chunk)) return void req.once('drain', pump);
        }
        if (sent >= body.length) req.end();
      };
      pump();
    },
  );
}

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const ranTool = () => records.some(r => r.event === 'tool_call');
const pdfOf = (bytes: number) => {
  const data = Buffer.alloc(bytes, 0x20);
  PDF.copy(data);
  return data;
};

async function firstTransactionId() {
  const { data } = (await api.runQuery(
    api.q('transactions').select(['id']),
  )) as { data: Array<{ id: string }> };
  return data[0].id;
}

describe('Large requests are admitted only to attach', () => {
  it('A 10 MB file: the call succeeds', async () => {
    await start();
    const id = await firstTransactionId();
    const res = await send(
      'writer',
      json(
        toolCall('write_attach_document', {
          transaction_id: id,
          file_base64: pdfOf(10 * MB).toString('base64'),
          name: 'big.pdf',
        }),
      ),
    );
    expect(res.status).toBe(200);
    const result = JSON.parse(res.text).result;
    expect(result.isError, result.content[0].text).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      size: 10 * MB,
      already_attached: false,
    });
  });

  it('Another tool with a large body, or a batch holding an attach call: refused, no tool runs', async () => {
    await start();
    const other = json(
      toolCall('list_accounts', { padding: 'x'.repeat(2_000_000) }),
    );
    expect((await send('writer', other)).status).toBe(413);
    const batch = json([
      toolCall('write_attach_document', {
        transaction_id: 't',
        file_base64: pdfOf(1_000_000).toString('base64'),
        name: 'a.pdf',
      }),
      toolCall('list_accounts', {}, 2),
    ]);
    expect((await send('writer', batch)).status).toBe(413);
    expect(ranTool()).toBe(false);
  });

  it("A reader's large body gets 413 while still sending, and no tool runs", async () => {
    await start();
    const body = json(
      toolCall('write_attach_document', {
        transaction_id: 't',
        file_base64: pdfOf(3 * MB).toString('base64'),
        name: 'a.pdf',
      }),
    );
    const res = await send('reader', body, { sendBytes: 1_500_000 });
    expect(res.status).toBe(413);
    expect(res.sentAll).toBe(false);
    expect(ranTool()).toBe(false);
  });

  it('A body over the cap for a writer gets 413', async () => {
    await start({ attach: { maxBytes: 1 * MB, dirs: [], hosted: true } });
    const body = json(
      toolCall('write_attach_document', {
        transaction_id: 't',
        file_base64: pdfOf(3 * MB).toString('base64'),
        name: 'a.pdf',
      }),
    );
    expect((await send('writer', body)).status).toBe(413);
    expect(ranTool()).toBe(false);
  });

  it('A path is refused and no file is read', async () => {
    await start();
    const res = await send(
      'writer',
      json(
        toolCall('write_attach_document', {
          transaction_id: await firstTransactionId(),
          path: '/etc/hosts',
        }),
      ),
    );
    expect(res.text).toMatch(/send file_base64 or use actual-mcp-bridge/);
  });
});

describe('Large requests are bounded', () => {
  const large = () => json({ padding: 'x'.repeat(3 * MB) });

  it('Too many at once: a third client and a second from one client get 429; small calls still served', async () => {
    await start();
    // Two large bodies held open past 1,000,000 bytes
    const a = send('w1', large(), { sendBytes: 1_200_000 });
    const b = send('w2', large(), { sendBytes: 1_200_000 });
    await vi.waitFor(() =>
      expect(records.filter(r => r.event === 'large_body').length).toBe(2),
    );
    const third = await send('w3', large(), { sendBytes: 1_200_000 });
    expect(third.status).toBe(429);
    expect(third.sentAll).toBe(false);
    const again = await send('w1', large(), { sendBytes: 1_200_000 });
    expect(again.status).toBe(429);
    const ping = await send(
      'w3',
      json({ jsonrpc: '2.0', id: 9, method: 'ping' }),
    );
    expect(ping.status).toBe(200);
    a.catch(() => undefined);
    b.catch(() => undefined);
  });

  it('A slow body gets 408 and another large body is admitted', async () => {
    await start({ largeBodies: { maxConcurrent: 1, timeoutMs: 300 } });
    const slow = await send('w1', large(), { sendBytes: 1_200_000 });
    expect(slow.status).toBe(408);
    expect(slow.sentAll).toBe(false);
    const next = await send('w2', large());
    // Admitted, then refused only because it is not an attach call
    expect(next.status).toBe(413);
  });
});

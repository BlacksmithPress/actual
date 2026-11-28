import { mkdtempSync } from 'fs';
import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';
import { vi } from 'vitest';

import { startHarness } from './client-harness';
import { closeBudget } from './connection';
import { classify, failure, Refusal } from './refusal';

const URL_TEXT = 'http://sync.example.test/secret-path';

let h: Awaited<ReturnType<typeof startHarness>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

const coded = (code: string) =>
  Object.assign(new Error(`failed at ${URL_TEXT}`), { code });

describe('Failures say their category and whether to retry', () => {
  it.each([
    ['network-failure', 'category=unreachable retryable=true'],
    ['internal', 'category=unreachable retryable=true'],
    ['token-expired', 'category=session_expired retryable=false'],
    ['unauthorized', 'category=session_expired retryable=false'],
    ['invalid-password', 'category=refused retryable=false'],
  ])('an engine %s', async (code, expected) => {
    h = await startHarness({ count: 1 });
    vi.spyOn(api, 'sync').mockRejectedValue(coded(code));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const res = await h.call('sync_budget');
    expect(res.isError).toBe(true);
    expect(res.text).toContain(expected);
    expect(res.text).not.toContain('example.test');
  });

  it('An unclassified error has no category and is not retryable', async () => {
    h = await startHarness({ count: 1 });
    vi.spyOn(api, 'getAccounts').mockRejectedValue(
      new Error(`engine bug ${h.secret}`),
    );
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const res = await h.call('list_accounts');
    expect(res.text).toMatch(/retryable=false/);
    expect(res.text).not.toMatch(/category=/);
    expect(res.text).not.toContain(h.secret);
  });

  it('A scope refusal', async () => {
    h = await startHarness({ count: 1 });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const res = await h.call('write_create_payee', { name: 'X' });
    expect(res.text).toMatch(/category=refused retryable=false/);
    expect(res.text).toMatch(/missing structure:write/);
  });

  it('A refusal can be retryable, and a failure of its own category', () => {
    expect(classify(new Refusal('x'))).toEqual({
      category: 'refused',
      retryable: false,
    });
    expect(classify(failure('x', 'timeout', true))).toEqual({
      category: 'timeout',
      retryable: true,
    });
    expect(classify({ reason: 'network-failure' })).toEqual({
      category: 'unreachable',
      retryable: true,
    });
    expect(classify('text')).toEqual({ retryable: false });
  });
});

describe("The engine's reasons", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await closeBudget().catch(() => null);
    server?.close();
    server = undefined;
  });

  async function codeOf(config: Record<string, unknown>) {
    try {
      await api.init({
        dataDir: mkdtempSync(join(tmpdir(), 'actual-mcp-reason-')),
        ...config,
      } as Parameters<typeof api.init>[0]);
    } catch (error) {
      return classify(error);
    }
    return null;
  }

  it('A stopped server is unreachable', async () => {
    // A port that was just closed: nothing listens there.
    const probe = createServer();
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise(r => probe.close(r));
    expect(
      await codeOf({
        serverURL: `http://127.0.0.1:${port}`,
        password: 'pw',
      }),
    ).toEqual({ category: 'unreachable', retryable: true });
  });

  it('A revoked token is an expired session', async () => {
    server = createServer((_req, res) => {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          status: 'error',
          reason: 'unauthorized',
          details: 'token-not-found',
        }),
      );
    });
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    expect(
      await codeOf({
        serverURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        sessionToken: 'revoked-token',
      }),
    ).toEqual({ category: 'session_expired', retryable: false });
  });

  it.each([502, 503, 504])(
    "A proxy's %i while the sync server is down is unreachable",
    async status => {
      server = createServer((_req, res) => {
        res.statusCode = status;
        res.setHeader('content-type', 'text/html');
        res.end('<html><body>Bad Gateway</body></html>');
      });
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
      expect(
        await codeOf({
          serverURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          password: 'pw',
        }),
      ).toEqual({ category: 'unreachable', retryable: true });
    },
  );

  it('A wrong password is refused', async () => {
    server = createServer((_req, res) => {
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'error', reason: 'invalid-password' }));
    });
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    expect(
      await codeOf({
        serverURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        password: 'wrong',
      }),
    ).toEqual({ category: 'refused', retryable: false });
  });
});

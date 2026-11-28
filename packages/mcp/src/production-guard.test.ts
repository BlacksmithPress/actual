import { createServer } from 'http';
import type { Server, ServerResponse } from 'http';
import type { AddressInfo } from 'net';

import { assertTokenNotAdmin } from './production-guard';
import { classify } from './refusal';

const TOKEN = 'minted-token-0123456789';
let server: Server;
let seenToken: string | undefined;
let seenUrl: string | undefined;
let reply: (res: ServerResponse) => void;

async function start() {
  server = createServer((req, res) => {
    seenToken = req.headers['x-actual-token'] as string;
    seenUrl = req.url;
    reply(res);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(() => new Promise(r => server?.close(r)));

const json = (status: number, body: unknown) => (res: ServerResponse) => {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
};

async function message(serverUrl: string) {
  try {
    await assertTokenNotAdmin({ serverUrl, sessionToken: TOKEN });
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

describe("A production token is never an administrator's", () => {
  it("An administrator's token", async () => {
    reply = json(200, {
      status: 'ok',
      data: { validated: true, permission: 'ADMIN' },
    });
    const url = await start();
    const m = await message(url);
    expect(m).toMatch(/administrator/);
    expect(m).not.toContain(TOKEN);
    expect(seenToken).toBe(TOKEN);
  });

  it('A token that cannot be validated', async () => {
    for (const r of [
      json(401, { status: 'error', reason: 'unauthorized' }),
      json(200, { status: 'ok', data: { validated: true } }), // no permission
      json(200, 'not an object'),
      (res: ServerResponse) => res.destroy(),
    ]) {
      reply = r;
      const url = await start();
      const m = await message(url);
      expect(m).toMatch(/could not be validated/);
      expect(m).not.toContain(TOKEN);
      await new Promise(r2 => server.close(r2));
    }
    // Nothing answering at all.
    expect(await message('http://127.0.0.1:1')).toMatch(
      /could not be validated/,
    );
  });

  it('A redirect fails closed and the token never follows it', async () => {
    let otherSaw: string | undefined;
    const other = createServer((req, res) => {
      otherSaw = req.headers['x-actual-token'] as string;
      json(200, { data: { permission: 'BASIC' } })(res);
    });
    await new Promise<void>(r => other.listen(0, '127.0.0.1', r));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/account/validate`;
    reply = res => {
      res.statusCode = 302;
      res.setHeader('location', otherUrl);
      res.end();
    };
    const m = await message(await start());
    await new Promise(r => other.close(r));
    expect(m).toMatch(/could not be validated/);
    expect(otherSaw).toBeUndefined();
  });

  it('Only exactly BASIC passes', async () => {
    for (const permission of [
      ' ADMIN',
      'ADMIN ',
      'ADMIN\n',
      'admin',
      'OWNER',
      '',
      'basic',
      ' BASIC',
    ]) {
      reply = json(200, { data: { permission } });
      const url = await start();
      expect(await message(url), JSON.stringify(permission)).toMatch(
        /administrator|could not be validated/,
      );
      await new Promise(r => server.close(r));
    }
    reply = json(200, { data: { permission: 'ADMIN' } });
    expect(await message(await start())).toMatch(/administrator/);
  });

  it('A path prefix in the server URL is kept', async () => {
    reply = json(200, { data: { permission: 'BASIC' } });
    const url = await start();
    for (const base of [`${url}/sync`, `${url}/sync/`]) {
      expect(await message(base)).toBe('');
      expect(seenUrl).toBe('/sync/account/validate');
    }
  });

  it('A non-administrator token passes', async () => {
    reply = json(200, {
      status: 'ok',
      data: { validated: true, permission: 'BASIC' },
    });
    expect(await message(await start())).toBe('');
  });

  it('Tells "could not reach the server" apart from a rejection', async () => {
    const categoryOf = async (url: string) => {
      try {
        await assertTokenNotAdmin({ serverUrl: url, sessionToken: TOKEN });
      } catch (error) {
        return classify(error).category;
      }
      return 'passed';
    };
    expect(await categoryOf('http://127.0.0.1:1')).toBe('unreachable');
    for (const [r, expected] of [
      [json(502, 'bad gateway'), 'unreachable'],
      [json(403, { status: 'error', reason: 'unauthorized' }), undefined],
      [json(200, { data: { permission: 'ADMIN' } }), undefined],
    ] as const) {
      reply = r;
      expect(await categoryOf(await start())).toBe(expected);
      await new Promise(r2 => server.close(r2));
    }
  });
});

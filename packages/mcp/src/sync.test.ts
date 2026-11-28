import * as api from '@actual-app/api';

import { buildFixtureBudget } from './fixture';
import { createServer } from './server';
import {
  recordLoaded,
  resetSyncState,
  setSyncBound,
  startRetrySchedule,
  startSyncSchedule,
  syncNow,
  syncStatus,
} from './sync';

let fixture: Awaited<ReturnType<typeof buildFixtureBudget>>;

beforeEach(() => resetSyncState());
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fixture?.cleanup();
});

describe('the copy stays fresh', () => {
  it('A failed sync', async () => {
    fixture = await buildFixtureBudget({ count: 2 });
    const sync = vi.spyOn(api, 'sync').mockResolvedValueOnce(undefined);
    await syncNow();
    const good = syncStatus().last_success;
    expect(good).toEqual(expect.any(String));

    sync.mockRejectedValue(new Error('sync server unreachable'));
    await expect(syncNow()).rejects.toThrow();

    // The tools still answer from the last copy, and the status says so.
    const [clientT, serverT] = (
      await import('@modelcontextprotocol/sdk/inMemory.js')
    ).InMemoryTransport.createLinkedPair();
    const { Client } =
      await import('@modelcontextprotocol/sdk/client/index.js');
    const server = createServer([]);
    await server.connect(serverT);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientT);
    const text = (field: unknown) =>
      JSON.parse((field as Array<{ text: string }>)[0].text);
    const accounts = text(
      (await client.callTool({ name: 'list_accounts', arguments: {} })).content,
    );
    expect(
      accounts.items.map((a: { text: { name: string } }) => a.text.name),
    ).toEqual(['Checking']);
    const status = text(
      (await client.callTool({ name: 'get_sync_status', arguments: {} }))
        .content,
    );
    expect(status).toMatchObject({
      last_success: good,
      last_attempt_failed: true,
    });
    await client.close();
  });

  it('Syncs are serialized', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    let running = 0;
    let overlapped = false;
    vi.spyOn(api, 'sync').mockImplementation(async () => {
      running++;
      if (running > 1) overlapped = true;
      await new Promise(resolve => setTimeout(resolve, 20));
      running--;
    });
    await Promise.all([syncNow(), syncNow(), syncNow()]);
    expect(overlapped).toBe(false);
    expect(api.sync).toHaveBeenCalledTimes(3);
  });

  it('A sync on an interval', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    const sync = vi.spyOn(api, 'sync').mockResolvedValue(undefined);
    vi.useFakeTimers();
    const stop = startSyncSchedule(1000);
    await vi.advanceTimersByTimeAsync(3500);
    stop();
    expect(sync).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it('A failing interval sync does not stop the schedule', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    const sync = vi
      .spyOn(api, 'sync')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(undefined);
    vi.useFakeTimers();
    const stop = startSyncSchedule(1000);
    await vi.advanceTimersByTimeAsync(2500);
    stop();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(syncStatus().last_attempt_failed).toBe(false);
  });
});

const unreachable = () =>
  Object.assign(new Error('fetch failed'), { code: 'network-failure' });

describe('Every entry reports its sync status', () => {
  it('says whether the budget is loaded', () => {
    expect(syncStatus().loaded).toBe(false);
    recordLoaded();
    expect(syncStatus()).toMatchObject({
      loaded: true,
      last_attempt_failed: false,
      last_success: expect.any(String),
    });
  });

  it('get_sync_status is on every server, without registerExtra', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    const { InMemoryTransport } =
      await import('@modelcontextprotocol/sdk/inMemory.js');
    const { Client } =
      await import('@modelcontextprotocol/sdk/client/index.js');
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer([]).connect(serverT);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientT);
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toContain('get_sync_status');
    await client.close();
  });

  it('A hung attempt is reported as failed until it succeeds', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    setSyncBound(50);
    let finish!: () => void;
    vi.spyOn(api, 'sync').mockReturnValue(new Promise<void>(r => (finish = r)));
    const pending = syncNow();
    await new Promise(r => setTimeout(r, 80));
    expect(syncStatus().last_attempt_failed).toBe(true);
    finish();
    await pending;
    expect(syncStatus().last_attempt_failed).toBe(false);
    expect(syncStatus().last_success).toEqual(expect.any(String));
  });

  it('A read during a sync answers from the local copy without waiting', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    vi.spyOn(api, 'sync').mockReturnValue(new Promise(() => undefined));
    void syncNow();
    const { InMemoryTransport } =
      await import('@modelcontextprotocol/sdk/inMemory.js');
    const { Client } =
      await import('@modelcontextprotocol/sdk/client/index.js');
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createServer([]).connect(serverT);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientT);
    const res = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
  });
});

describe('The stdio schedule', () => {
  it('retries sooner after an unreachable failure, doubling up to the interval', async () => {
    vi.useFakeTimers();
    const at: number[] = [];
    const start = Date.now();
    const step = vi.fn(async () => {
      at.push(Date.now() - start);
      if (at.length <= 3) throw unreachable();
    });
    const stop = startRetrySchedule(step, 60_000);
    await vi.advanceTimersByTimeAsync(100_000);
    stop();
    // 0, then 5 s, 10 s and 20 s later, then the interval
    expect(at).toEqual([0, 5_000, 15_000, 35_000, 95_000]);
  });

  it('waits the full interval after another failure', async () => {
    vi.useFakeTimers();
    const step = vi.fn(async () => {
      throw Object.assign(new Error('no'), { code: 'invalid-password' });
    });
    const stop = startRetrySchedule(step, 60_000);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(step).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(step).toHaveBeenCalledTimes(2);
    stop();
  });

  it('A failure and then a success, without a restart', async () => {
    fixture = await buildFixtureBudget({ count: 1 });
    recordLoaded();
    const good = syncStatus().last_success;
    vi.spyOn(api, 'sync')
      .mockRejectedValueOnce(unreachable())
      .mockResolvedValue(undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 1000);
    const stop = startRetrySchedule(syncNow, 60_000);
    await vi.advanceTimersByTimeAsync(10);
    expect(syncStatus()).toMatchObject({
      last_attempt_failed: true,
      last_success: good,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    stop();
    expect(syncStatus().last_attempt_failed).toBe(false);
    expect(syncStatus().last_success! > good!).toBe(true);
  });
});

it('A failed sync_budget brings the next sync forward', async () => {
  fixture = await buildFixtureBudget({ count: 1 });
  recordLoaded();
  const sync = vi.spyOn(api, 'sync').mockResolvedValue(undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const stop = startRetrySchedule(syncNow, 60_000);
  await vi.advanceTimersByTimeAsync(10);
  expect(sync).toHaveBeenCalledTimes(1);
  // A tool call's sync fails because the server is down
  sync.mockRejectedValueOnce(unreachable());
  await expect(syncNow()).rejects.toThrow();
  expect(sync).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5_100);
  stop();
  expect(sync).toHaveBeenCalledTimes(3);
  expect(syncStatus().last_attempt_failed).toBe(false);
});

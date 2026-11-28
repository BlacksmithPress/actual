import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

import * as api from '@actual-app/api';
import { vi } from 'vitest';

import { startHarness } from './client-harness';

const BOUND = 300;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** A promise and its resolve/reject, to hold an engine call open. */
function held<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let h: Awaited<ReturnType<typeof startHarness>>;
let stderr: string[];

beforeEach(() => {
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
});

const lines = () =>
  existsSync(h.auditLog)
    ? readFileSync(h.auditLog, 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l))
    : [];

describe('Every tool call is time-bounded', () => {
  it('A read that never answers is a timeout, retryable', async () => {
    h = await startHarness({ count: 1 }, { timeoutMs: BOUND });
    vi.spyOn(api, 'getAccounts').mockReturnValue(new Promise(() => undefined));
    const started = Date.now();
    const res = await h.call('list_accounts');
    expect(Date.now() - started).toBeLessThan(BOUND + 500);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/category=timeout retryable=true/);
  });

  it('A late error goes to stderr only, scrubbed, and does not crash', async () => {
    h = await startHarness({ count: 1 }, { timeoutMs: BOUND });
    const late = held<never>();
    vi.spyOn(api, 'getAccounts').mockReturnValue(late.promise);
    const res = await h.call('list_accounts');
    expect(res.text).toMatch(/category=timeout/);
    late.reject(new Error(`boom ${h.secret}`));
    await sleep(20);
    const out = stderr.join('');
    expect(out).toMatch(/list_accounts/);
    expect(out).toMatch(/failed/);
    expect(out).not.toContain(h.secret);
    // The server still answers
    vi.mocked(api.getAccounts).mockRestore();
    expect((await h.call('list_accounts')).isError).toBe(false);
  });

  it('A late result is discarded: its data appears in no output', async () => {
    h = await startHarness({ count: 1 }, { timeoutMs: BOUND });
    const late = held<Array<Record<string, unknown>>>();
    vi.spyOn(api, 'getAccounts').mockReturnValue(late.promise as never);
    const res = await h.call('list_accounts');
    late.resolve([
      { id: 'late-account', name: 'Late Secret Account', offbudget: false },
    ]);
    await sleep(20);
    expect(res.text).not.toContain('Late Secret Account');
    const out = stderr.join('');
    expect(out).not.toContain('Late Secret Account');
    expect(out).not.toContain('late-account');
    // At most one fixed line records it
    expect(stderr.filter(l => /list_accounts/.test(l)).length).toBeLessThan(3);
  });

  it('The bound is 30 seconds by default', async () => {
    h = await startHarness({ count: 1 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(api, 'getAccounts').mockReturnValue(new Promise(() => undefined));
    const pending = h.call('list_accounts');
    await vi.advanceTimersByTimeAsync(29_000);
    let done = false;
    void pending.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await pending).text).toMatch(/category=timeout/);
    vi.useRealTimers();
  });
});

describe('A timed-out write is reported truthfully', () => {
  it('A write stuck before writing: nothing changed, retryable, and no line or change follows', async () => {
    h = await startHarness({ count: 1 }, { writes: true, timeoutMs: BOUND });
    const read = held<Awaited<ReturnType<typeof api.getPayees>>>();
    const realPayees = await api.getPayees();
    vi.spyOn(api, 'getPayees').mockReturnValue(read.promise);
    const create = vi.spyOn(api, 'createPayee');
    const res = await h.call('write_create_payee', { name: 'Stuck Payee' });
    expect(res.text).toMatch(/category=timeout retryable=true/);
    expect(res.text).toMatch(/Nothing changed/);
    read.resolve(realPayees);
    await sleep(50);
    expect(create).not.toHaveBeenCalled();
    expect(lines().filter(l => l.phase === 'attempt')).toEqual([]);
  });

  it('A write stuck while writing: unknown outcome, not retryable, with its write_id; the outcome line follows', async () => {
    h = await startHarness({ count: 1 }, { writes: true, timeoutMs: BOUND });
    const write = held<string>();
    vi.spyOn(api, 'createPayee').mockReturnValue(write.promise);
    const res = await h.call('write_create_payee', { name: 'Slow Payee' });
    expect(res.text).toMatch(/category=timeout retryable=false/);
    expect(res.text).toMatch(/unknown/);
    const [attempt] = lines();
    expect(attempt.phase).toBe('attempt');
    expect(res.text).toContain(attempt.call_id);
    expect(lines()).toHaveLength(1);
    write.resolve('payee-late');
    await sleep(50);
    expect(lines().map(l => l.phase)).toEqual(['attempt', 'outcome']);
    expect(lines()[1]).toMatchObject({
      call_id: attempt.call_id,
      status: 'ok',
    });
  });

  it('A network error after the attempt line is not retryable', async () => {
    h = await startHarness({ count: 1 }, { writes: true, timeoutMs: BOUND });
    vi.spyOn(api, 'createPayee').mockRejectedValue(
      Object.assign(new Error('fetch failed'), { code: 'network-failure' }),
    );
    const res = await h.call('write_create_payee', { name: 'Net Payee' });
    expect(res.text).toMatch(/category=unreachable retryable=false/);
  });

  it('A network error before the attempt line is retryable', async () => {
    h = await startHarness({ count: 1 }, { writes: true, timeoutMs: BOUND });
    vi.spyOn(api, 'getPayees').mockRejectedValue(
      Object.assign(new Error('fetch failed'), { code: 'network-failure' }),
    );
    const res = await h.call('write_create_payee', { name: 'Net Payee' });
    expect(res.text).toMatch(/category=unreachable retryable=true/);
  });
});

describe('A timed-out write keeps the write lock', () => {
  it('A write behind a slow one is refused, retryable; after the first settles it succeeds', async () => {
    h = await startHarness({ count: 1 }, { writes: true, timeoutMs: BOUND });
    const write = held<string>();
    const real = api.createPayee;
    vi.spyOn(api, 'createPayee').mockReturnValueOnce(write.promise);
    const first = await h.call('write_create_payee', { name: 'First' });
    expect(first.text).toMatch(/category=timeout retryable=false/);
    const second = await h.call('write_create_payee', { name: 'Second' });
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/retryable=true/);
    expect(second.text).toMatch(/Nothing changed/);
    expect(lines().filter(l => l.phase === 'attempt')).toHaveLength(1);
    write.resolve(await real({ name: 'First' }));
    await sleep(50);
    const third = await h.call('write_create_payee', { name: 'Third' });
    expect(third.isError).toBe(false);
  });
});

it('Every write appends its attempt line through loggedWrite, so one check covers them all', () => {
  const dir = join(__dirname, 'tools', 'write');
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const source = readFileSync(join(dir, file), 'utf8');
    if (file === 'shared.ts') continue;
    expect(source, file).not.toMatch(/phase: 'attempt'/);
  }
});

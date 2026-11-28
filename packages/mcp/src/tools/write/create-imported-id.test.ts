import { existsSync, readFileSync } from 'fs';

import * as api from '@actual-app/api';

import { startHarness } from '#client-harness';

const BOUND = 300;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

let h: Awaited<ReturnType<typeof startHarness>>;

afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

async function setup(options: { timeoutMs?: number } = {}) {
  h = await startHarness({ count: 1 }, { writes: true, ...options });
  // The fixture has no sync server
  const sync = vi.spyOn(api, 'sync').mockResolvedValue(undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return { account: h.fixture.accountId, sync };
}

type Tx = {
  id: string;
  account: string;
  date: string;
  amount: number;
  imported_id: string | null;
};

async function rows(filter: Record<string, unknown> = {}) {
  const { data } = (await api.runQuery(
    api
      .q('transactions')
      .filter(filter)
      .options({ splits: 'all' })
      .select(['id', 'account', 'date', 'amount', 'imported_id']),
  )) as { data: Tx[] };
  return data;
}

const lines = () =>
  existsSync(h.auditLog)
    ? readFileSync(h.auditLog, 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l))
    : [];

const row = (imported_id?: string, amount = -100) => ({
  date: '2026-02-01',
  amount,
  ...(imported_id === undefined ? {} : { imported_id }),
});

const create = (
  account_id: string,
  transactions: Array<Record<string, unknown>>,
) => h.call('write_create_transactions', { account_id, transactions });

describe('A create skips known imported ids', () => {
  it('A resent batch creates nothing and reports every row', async () => {
    const { account } = await setup();
    const batch = [row("kiro:o'brien"), row('$kiro:2', -200)];
    const first = await create(account, batch);
    expect(first.isError).toBe(false);
    expect(first.json.items).toHaveLength(2);
    expect(first.json.duplicates).toBeUndefined();
    const before = await rows();

    const add = vi.spyOn(api, 'addTransactions');
    const again = await create(account, batch);

    expect(again.isError).toBe(false);
    expect(again.json.items).toEqual([]);
    const idOf = (v: string) => before.find(t => t.imported_id === v)!.id;
    expect(again.json.duplicates).toEqual([
      { index: 0, transaction_id: idOf("kiro:o'brien") },
      { index: 1, transaction_id: idOf('$kiro:2') },
    ]);
    expect(add).not.toHaveBeenCalled();
    expect(await rows()).toEqual(before);
  });

  it('A mixed batch creates only the new rows', async () => {
    const { account } = await setup();
    await create(account, [row('a')]);
    const res = await create(account, [row('b', -200), row('a'), row('c')]);
    expect(res.json.items).toHaveLength(2);
    expect(res.json.duplicates).toEqual([
      { index: 1, transaction_id: expect.any(String) },
    ]);
    expect(await rows()).toHaveLength(4);
  });

  it('Two rows with one id create one', async () => {
    const { account } = await setup();
    const res = await create(account, [row('a'), row('b'), row('a', -999)]);
    expect(res.json.items).toHaveLength(2);
    expect(res.json.duplicates).toEqual([{ index: 2, same_as_index: 0 }]);
    expect(await rows({ imported_id: 'a' })).toMatchObject([{ amount: -100 }]);
  });

  it('The same id on another account is created; matching is exact', async () => {
    const { account } = await setup();
    const savings = await api.createAccount({ name: 'Savings' }, 0);
    await create(account, [row('a')]);
    const other = await create(savings, [row('a')]);
    expect(other.json.items).toHaveLength(1);
    const cased = await create(account, [row('A'), row(' a')]);
    expect(cased.json.items).toHaveLength(2);
  });

  it('A split parent with the id counts', async () => {
    const { account } = await setup();
    await api.addTransactions(account, [
      {
        date: '2026-01-02',
        amount: -300,
        imported_id: 'split',
        subtransactions: [{ amount: -100 }, { amount: -200 }],
      },
    ]);
    const res = await create(account, [row('split')]);
    expect(res.json.items).toEqual([]);
    expect(res.json.duplicates).toHaveLength(1);
  });

  it('A deleted transaction does not count', async () => {
    const { account } = await setup();
    const made = await create(account, [row('a')]);
    await api.deleteTransaction(made.json.items[0].id);
    const res = await create(account, [row('a')]);
    expect(res.json.items).toHaveLength(1);
  });

  it('An existing row is unchanged, even when date and amount differ', async () => {
    const { account } = await setup();
    await create(account, [row('a')]);
    const before = await rows();
    await create(account, [{ ...row('a', -5000), date: '2026-03-09' }]);
    expect(await rows()).toEqual(before);
  });

  it('Rows without an id are created every time, with no sync', async () => {
    const { account, sync } = await setup();
    await create(account, [row()]);
    const res = await create(account, [row()]);
    expect(res.json.items).toHaveLength(1);
    expect(await rows()).toHaveLength(3);
    expect(sync).not.toHaveBeenCalled();
  });

  it('Empty and 201-character ids are refused', async () => {
    const { account } = await setup();
    for (const bad of ['', 'x'.repeat(201)]) {
      const res = await create(account, [row(bad)]);
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/imported_id/);
    }
    expect((await create(account, [row('x'.repeat(200))])).isError).toBe(false);
    expect(await rows()).toHaveLength(2);
  });

  it('An id with an unpaired surrogate is refused, however often it is sent', async () => {
    const { account, sync } = await setup();
    for (const bad of ['p\ud800', '\udc00q']) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await create(account, [row('fine'), row(bad)]);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(/well-formed/);
      }
    }
    expect(await rows()).toHaveLength(1);
    expect(lines()).toEqual([]);
    expect(sync).not.toHaveBeenCalled();
    // A paired surrogate (an emoji) is well-formed and deduplicates
    await create(account, [row('p\ud83d\ude00')]);
    const again = await create(account, [row('p\ud83d\ude00')]);
    expect(again.json.duplicates).toHaveLength(1);
  });

  it('The moved-history check covers only rows that will be created', async () => {
    await setup();
    const account = await api.createAccount(
      { name: 'Brokerage', offbudget: true },
      0,
    );
    await api.addTransactions(account, [{ date: '2026-09-15', amount: 100 }]);
    await api.moveAccountOnBudget(account, '2026-10-01');
    const early = { date: '2026-09-20', amount: 1, imported_id: 'a' };
    expect((await create(account, [early])).isError).toBe(false);
    const category = (await api.getCategories()).find(c => c.name === 'Rent')!;
    const categorized = { ...early, category_id: category.id };

    const skipped = await create(account, [categorized]);
    expect(skipped.json.duplicates).toHaveLength(1);

    const refused = await create(account, [
      { ...categorized, imported_id: 'b' },
    ]);
    expect(refused.text).toMatch(/in the app/);
  });
});

describe('The duplicate check sees synced rows', () => {
  it('A row from another copy is skipped, and not counted as created', async () => {
    const { account, sync } = await setup();
    sync.mockImplementationOnce(async () => {
      await api.addTransactions(account, [row('pushed')]);
    });
    const res = await create(account, [row('pushed'), row('mine', -200)]);
    expect(res.json.duplicates).toEqual([
      { index: 0, transaction_id: expect.any(String) },
    ]);
    expect(res.json.items).toHaveLength(1);
    expect(lines()[1].created).toEqual([res.json.items[0].id]);
  });

  it('A failed sync refuses with nothing changed', async () => {
    const { account, sync } = await setup();
    sync.mockRejectedValue(
      Object.assign(new Error('fetch failed'), { code: 'network-failure' }),
    );
    const res = await create(account, [row('a')]);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/category=unreachable retryable=true/);
    expect(res.text).toMatch(/Nothing changed/);
    expect(await rows()).toHaveLength(1);
    expect(lines()).toEqual([]);
  });

  it('Two identical calls in parallel create one set', async () => {
    const { account, sync } = await setup();
    sync.mockImplementation(() => sleep(20));
    const batch = [row('a'), row('b')];
    const [one, two] = await Promise.all([
      create(account, batch),
      create(account, batch),
    ]);
    expect(one.json.items.length + two.json.items.length).toBe(2);
    expect(await rows()).toHaveLength(3);
  });
});

describe('Skipped rows are audited', () => {
  it('The attempt line names the rows created and skipped', async () => {
    const { account } = await setup();
    const first = await create(account, [row('a')]);
    const existing = first.json.items[0].id;
    const res = await create(account, [row('a'), row('b'), row('b')]);
    const [, , attempt, outcome] = lines();
    expect(attempt.changes).toEqual([
      expect.objectContaining({
        field: 'transaction',
        after: expect.objectContaining({ imported_id: 'b' }),
      }),
    ]);
    expect(attempt.skipped).toEqual([
      { index: 0, transaction_id: existing, imported_id: 'a' },
      { index: 2, same_as_index: 1, imported_id: 'b' },
    ]);
    expect(outcome.created).toEqual([res.json.items[0].id]);
  });

  it('An all-duplicate call logs both lines and cannot be undone', async () => {
    const { account } = await setup();
    await create(account, [row('a')]);
    const res = await create(account, [row('a')]);
    const [, , attempt, outcome] = lines();
    expect(attempt).toMatchObject({ phase: 'attempt', changes: [] });
    expect(attempt.skipped).toHaveLength(1);
    expect(outcome).toMatchObject({
      status: 'ok',
      applied: [],
      created: [],
      call_id: res.json.write_id,
    });

    const list = await h.call('list_writes');
    expect(list.json.writes[0]).toMatchObject({
      write_id: res.json.write_id,
      undoable: false,
      reason: 'nothing was created',
    });
    const before = await rows();
    const undo = await h.call('write_undo', { write_id: res.json.write_id });
    expect(undo.isError).toBe(true);
    expect(undo.text).toMatch(/nothing was created/);
    expect(await rows()).toEqual(before);
  });

  it('Undo of a mixed call deletes only the created rows, and a resend creates them again', async () => {
    const { account } = await setup();
    await create(account, [row('a')]);
    const mixed = await create(account, [row('a'), row('b')]);
    const undo = await h.call('write_undo', { write_id: mixed.json.write_id });
    expect(undo.isError).toBe(false);
    const left = (await rows()).map(t => t.imported_id);
    expect(left).toHaveLength(2);
    expect(left).toEqual(expect.arrayContaining(['a', null]));
    const resent = await create(account, [row('a'), row('b')]);
    expect(resent.json.items).toHaveLength(1);
  });
});

describe('A create with imported ids may be resent', () => {
  /** Holds the insert open until `release`, then runs it for real. */
  function slowInsert() {
    const real = api.addTransactions;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    vi.spyOn(api, 'addTransactions').mockImplementationOnce(
      async (...args: Parameters<typeof real>) => {
        await gate;
        return real(...args);
      },
    );
    return () => release();
  }

  it('A timeout while writing is retryable, and the resend creates nothing', async () => {
    const { account } = await setup({ timeoutMs: BOUND });
    const release = slowInsert();
    const batch = [row('a'), row('b')];
    const res = await create(account, batch);
    expect(res.text).toMatch(/category=timeout retryable=true/);
    expect(res.text).toMatch(/Resend the same batch/);
    expect(res.text).toContain(lines()[0].call_id);
    release();
    await sleep(100);
    const again = await create(account, batch);
    expect(again.json.items).toEqual([]);
    expect(again.json.duplicates).toHaveLength(2);
    expect(await rows()).toHaveLength(3);
  });

  it('One row without an id makes it not retryable', async () => {
    const { account } = await setup({ timeoutMs: BOUND });
    const release = slowInsert();
    const res = await create(account, [row('a'), row()]);
    expect(res.text).toMatch(/category=timeout retryable=false/);
    expect(res.text).not.toMatch(/Resend/);
    release();
    await sleep(100);
  });

  it('A network error after the attempt line is not retryable', async () => {
    const { account } = await setup();
    vi.spyOn(api, 'addTransactions').mockRejectedValueOnce(
      Object.assign(new Error('fetch failed'), { code: 'network-failure' }),
    );
    const res = await create(account, [row('a')]);
    expect(res.text).toMatch(/category=unreachable retryable=false/);
  });
});

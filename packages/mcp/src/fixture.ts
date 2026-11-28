import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';

import { closeBudget, initEngine, internal } from './connection';

export type FixtureTransaction = {
  payee_name?: string;
  imported_payee?: string;
  notes?: string;
};

/**
 * Builds a throwaway budget in a temp data directory through the real API
 * (no sync server): one on-budget account "Checking" with `count`
 * transactions, one category and one payee. Call `cleanup` when done.
 * With `serverURL` the session is signed in there and the budget has a cloud
 * file id, so documents can be attached (see attachment-server.ts).
 */
export async function buildFixtureBudget({
  count = 3,
  overrides = {},
  serverURL,
}: {
  count?: number;
  overrides?: FixtureTransaction;
  serverURL?: string;
} = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'actual-mcp-fixture-'));
  await initEngine(
    serverURL
      ? { dataDir, serverURL, sessionToken: 'fixture-token' }
      : { dataDir },
  );
  let accountId = '';
  await api.runImport('fixture', async () => {
    accountId = await api.createAccount({ name: 'Checking', offbudget: false });
    const groupId = await api.createCategoryGroup({ name: 'Bills' });
    await api.createCategory({ name: 'Rent', group_id: groupId });
    await api.createPayee({ name: 'Landlord' });
    const day = (i: number) =>
      new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    await api.addTransactions(
      accountId,
      Array.from({ length: count }, (_, i) => ({
        date: day(i),
        amount: -(i + 1) * 100,
        ...overrides,
      })),
    );
  });
  if (serverURL) {
    await internal()?.send('save-prefs', { cloudFileId: 'fixture-cloud-file' });
  }
  return {
    dataDir,
    accountId,
    cleanup: async () => {
      await closeBudget();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

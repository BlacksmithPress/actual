import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';

import { loadConfig } from './config';
import { closeBudget, lookupUserId, openBudget } from './connection';
import { DEFAULT_LIMITS } from './limits';

afterEach(async () => {
  await closeBudget();
});

describe('openBudget', () => {
  it('A failed sign-in', async () => {
    const password = 'wrong-password-123';
    const encryptionPassword = 'enc-key-456';
    const error = await openBudget({
      serverUrl: 'http://127.0.0.1:1',
      password,
      syncId: 'sync',
      encryptionPassword,
      dataDir: mkdtempSync(join(tmpdir(), 'actual-mcp-')),
      env: 'local',
      writes: false,
      limits: DEFAULT_LIMITS,
      auditLog: '',
      toolTimeoutMs: 30_000,
      syncIntervalMs: 300_000,
      secrets: [password, encryptionPassword],
    }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toBe('Could not sign in to the Actual server');
    expect(error?.message).not.toContain(password);
    expect(error?.message).not.toContain(encryptionPassword);
  });

  it('The writes entry opens its own data directory', async () => {
    const env = {
      ACTUAL_SERVER_URL: 'http://127.0.0.1:1',
      ACTUAL_PASSWORD: 'pw',
      ACTUAL_SYNC_ID: 'sync',
      ACTUAL_DATA_DIR: join(tmpdir(), 'actual-mcp-conn', 'shared'),
    };
    const init = vi.spyOn(api, 'init').mockRejectedValue(new Error('stop'));
    await openBudget(loadConfig(env)).catch(() => null);
    await openBudget(loadConfig(env, ['--writes'])).catch(() => null);
    expect(init.mock.calls.map(c => c[0]?.dataDir)).toEqual([
      env.ACTUAL_DATA_DIR,
      `${env.ACTUAL_DATA_DIR}-writes`,
    ]);
  });
});

describe('lookupUserId', () => {
  it('An audit line names its identity', async () => {
    const send = vi.fn().mockResolvedValue({ userId: 'user-7' });
    expect(await lookupUserId({ send })).toBe('user-7');
    expect(send).toHaveBeenCalledWith('subscribe-get-user');
  });

  it('A missing user id is unknown, never an error', async () => {
    expect(await lookupUserId(null)).toBe('unknown');
    expect(await lookupUserId({ send: async () => ({ offline: true }) })).toBe(
      'unknown',
    );
    expect(
      await lookupUserId({
        send: async () => {
          throw new Error('boom');
        },
      }),
    ).toBe('unknown');
  });
});

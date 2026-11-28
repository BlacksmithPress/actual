import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadAttachDirs, PATH_REFUSED, readAttachFile } from './attach-file';

// A cloud placeholder blocks in read() while it downloads: here it never returns
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof FsPromises>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      return Object.assign(handle, {
        read: () => new Promise(() => undefined),
      });
    },
  };
});

it('A read that does not finish in time gets the same refusal', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'actual-attach-')));
  try {
    writeFileSync(join(dir, 'a.pdf'), '%PDF-1.7\n');
    const dirs = loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: dir });
    await expect(
      readAttachFile(join(dir, 'a.pdf'), dirs, 1024, 200),
    ).rejects.toThrow(PATH_REFUSED);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

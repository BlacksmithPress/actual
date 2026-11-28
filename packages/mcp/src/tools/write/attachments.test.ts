import { createHash } from 'crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import * as api from '@actual-app/api';

import { loadAttachDirs } from '#attach-file';
import { startAttachmentServer } from '#attachment-server';
import { startHarness } from '#client-harness';
import { internal } from '#connection';
import type { Scope } from '#grants';

const MB = 1024 * 1024;
const PDF = Buffer.from('%PDF-1.7\nsynthetic receipt\n');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const HEIC = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypheic'),
]);
const TOOL = 'write_attach_document';

let h: Awaited<ReturnType<typeof startHarness>>;
let server: Awaited<ReturnType<typeof startAttachmentServer>>;
let folder: string;

afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  await server?.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

async function start({
  scopes,
  hosted = false,
  maxMB = 10,
  dirs = false,
  timeoutMs,
}: {
  scopes?: Scope[];
  hosted?: boolean;
  maxMB?: number;
  dirs?: boolean;
  timeoutMs?: number;
} = {}) {
  server = await startAttachmentServer();
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'actual-receipts-')));
  writeFileSync(join(folder, 'a.pdf'), PDF);
  h = await startHarness(
    { count: 2, serverURL: server.url },
    {
      ...(scopes
        ? { grant: { scopes, confirm_destructive: false } }
        : { writes: true }),
      timeoutMs,
      attach: {
        maxBytes: maxMB * MB,
        hosted,
        dirs: dirs ? loadAttachDirs({ ACTUAL_MCP_ATTACH_DIRS: folder }) : [],
      },
    },
  );
  // No sync server protocol here: a sync is a no-op unless a test says so
  vi.spyOn(api, 'sync').mockResolvedValue(undefined);
}

async function transactionIds() {
  const rows = await api.getTransactions(
    h.fixture.accountId,
    '2026-01-01',
    '2026-12-31',
  );
  return rows.map(t => t.id);
}

function auditLines() {
  if (!existsSync(h.auditLog)) return [];
  return readFileSync(h.auditLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));
}

async function attached(transactionId: string) {
  return (
    await h.call('list_transaction_attachments', {
      transaction_id: transactionId,
    })
  ).json.items as Array<{ id: string; text: { name: string } }>;
}

const b64 = (data: Buffer) => data.toString('base64');

async function expectRefused(args: Record<string, unknown>, text?: RegExp) {
  const logged = auditLines().length;
  const uploads = server.state.uploads;
  const res = await h.call(TOOL, args);
  expect(res.isError, res.text).toBe(true);
  if (text) expect(res.text).toMatch(text);
  expect(auditLines().length).toBe(logged);
  expect(server.state.uploads).toBe(uploads);
  return res.text;
}

describe('The attach document tool', () => {
  it('Attach from base64: returns the id and list_transaction_attachments lists it', async () => {
    await start();
    const [id] = await transactionIds();
    const res = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(JPEG),
      name: 'receipt.jpg',
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.json).toMatchObject({
      transaction_id: id,
      mime: 'image/jpeg',
      size: JPEG.length,
      already_attached: false,
    });
    expect(res.json.text.name).toBe('receipt.jpg');
    expect(typeof res.json.write_id).toBe('string');
    const listed = await attached(id);
    expect(listed.map(a => a.id)).toEqual([res.json.attachment_id]);
    // The engine's own attach: the blob on the server is what it stored
    expect(server.state.blobs.size).toBe(1);
    const opened = (await internal()?.send('transaction-attachment-open', {
      id: res.json.attachment_id,
    })) as { data: Uint8Array };
    expect(Buffer.from(opened.data).equals(JPEG)).toBe(true);
  });

  it('Both inputs or neither: refused, nothing changed', async () => {
    await start({ dirs: true });
    const [id] = await transactionIds();
    await expectRefused(
      {
        transaction_id: id,
        file_base64: b64(PDF),
        path: join(folder, 'a.pdf'),
        name: 'a.pdf',
      },
      /exactly one of file_base64 and path/,
    );
    await expectRefused(
      { transaction_id: id, name: 'a.pdf' },
      /exactly one of file_base64 and path/,
    );
    expect(await attached(id)).toEqual([]);
  });

  it('A deceptive or bad name: refused, nothing changed', async () => {
    await start();
    const [id] = await transactionIds();
    for (const name of [
      'invoice‮fdp.exe',
      'a\nb.pdf',
      'dir/a.pdf',
      'dir\\a.pdf',
      '',
      'x'.repeat(201),
    ]) {
      await expectRefused(
        { transaction_id: id, file_base64: b64(PDF), name },
        /name must be 1 to 200 characters/,
      );
    }
    await expectRefused(
      { transaction_id: id, file_base64: b64(PDF) },
      /name is required with file_base64/,
    );
    await expectRefused({
      transaction_id: id,
      file_base64: b64(PDF),
      name: 'a.pdf',
      extra: 1,
    });
  });

  it('Without the scope on stdio: refused by scope, no file read', async () => {
    await start({ scopes: ['budget:read'], dirs: true });
    const [id] = await transactionIds();
    // Removing the file proves nothing opened it: the scope refusal comes first
    rmSync(join(folder, 'a.pdf'));
    const res = await h.call(TOOL, {
      transaction_id: id,
      path: join(folder, 'a.pdf'),
    });
    const text = res.text;
    expect(res.isError).toBe(true);
    // Only the wrapper's scope refusal is logged
    expect(auditLines().map(l => l.phase)).toEqual(['refused']);
    expect(server.state.uploads).toBe(0);
    expect(text).toMatch(/needs transactions:write/);
    expect(text).not.toMatch(/cannot be attached/);
  });

  it('is annotated neither read-only nor destructive', async () => {
    await start();
    const { tools } = await h.client.listTools();
    const tool = tools.find(t => t.name === TOOL)!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual([
      'file_base64',
      'name',
      'path',
      'transaction_id',
    ]);
  });
});

describe('The attach tool refuses before any audit line', () => {
  it('An unknown transaction, invalid base64, a wrong type, HEIC, over the limit', async () => {
    await start({ maxMB: 1 });
    const [id] = await transactionIds();
    await expectRefused(
      { transaction_id: 'no-such-id', file_base64: b64(PDF), name: 'a.pdf' },
      /existing row/,
    );
    await expectRefused(
      { transaction_id: id, file_base64: '%%%not base64', name: 'a.pdf' },
      /not valid base64/,
    );
    await expectRefused(
      {
        transaction_id: id,
        file_base64: b64(Buffer.from('just text')),
        name: 'receipt.pdf',
      },
      /not a PDF, JPEG, PNG or WebP/,
    );
    await expectRefused(
      { transaction_id: id, file_base64: b64(HEIC), name: 'p.heic' },
      /HEIC/,
    );
    const big = Buffer.alloc(MB + 1);
    PDF.copy(big);
    await expectRefused(
      { transaction_id: id, file_base64: b64(big), name: 'big.pdf' },
      /larger than 1 MB/,
    );
    expect(await attached(id)).toEqual([]);
  });
});

describe('A repeated attach changes nothing', () => {
  it('The same call twice, and the same bytes under another name', async () => {
    await start();
    const [id] = await transactionIds();
    const args = { transaction_id: id, file_base64: b64(PDF), name: 'a.pdf' };
    const first = (await h.call(TOOL, args)).json;
    const lines = auditLines().length;
    const uploads = server.state.uploads;

    const again = await h.call(TOOL, args);
    const renamed = await h.call(TOOL, { ...args, name: 'b.pdf' });
    for (const res of [again, renamed]) {
      expect(res.isError, res.text).toBe(false);
      expect(res.json).toMatchObject({
        attachment_id: first.attachment_id,
        already_attached: true,
      });
      expect(res.json.write_id).toBeUndefined();
    }
    expect(auditLines().length).toBe(lines);
    expect(server.state.uploads).toBe(uploads);
    expect(await attached(id)).toHaveLength(1);
  });

  it('A split line attaches to its parent, and its repeat finds the parent copy', async () => {
    await start();
    await api.addTransactions(h.fixture.accountId, [
      {
        date: '2026-02-01',
        amount: -100,
        subtransactions: [{ amount: -50 }, { amount: -50 }],
      },
    ]);
    const { data } = (await api.runQuery(
      api
        .q('transactions')
        .filter({ date: '2026-02-01', is_child: true })
        .select(['id', 'parent_id'])
        .options({ splits: 'all' }),
    )) as { data: Array<{ id: string; parent_id: string }> };
    const parent = data[0].parent_id;
    const child = data[0].id;
    const res = await h.call(TOOL, {
      transaction_id: child,
      file_base64: b64(JPEG),
      name: 'r.jpg',
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.json.transaction_id).toBe(parent);
    const again = await h.call(TOOL, {
      transaction_id: data[1].id,
      file_base64: b64(JPEG),
      name: 'r.jpg',
    });
    expect(again.json).toMatchObject({
      attachment_id: res.json.attachment_id,
      already_attached: true,
    });
  });

  it('Already attached in the app counts; removed or different does not', async () => {
    await start();
    const [id] = await transactionIds();
    const inApp = (await internal()?.send('transaction-attachment-add', {
      transactionId: id,
      name: 'app.pdf',
      data: new Uint8Array(PDF),
    })) as { attachment: { id: string } };
    const found = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(PDF),
      name: 'mcp.pdf',
    });
    expect(found.json).toMatchObject({
      attachment_id: inApp.attachment.id,
      already_attached: true,
    });

    await internal()?.send('transaction-attachment-remove', {
      id: inApp.attachment.id,
    });
    const after = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(PDF),
      name: 'mcp.pdf',
    });
    expect(after.json.already_attached).toBe(false);
    expect(after.json.attachment_id).not.toBe(inApp.attachment.id);
    const other = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(JPEG),
      name: 'other.jpg',
    });
    expect(other.json.already_attached).toBe(false);
    expect(await attached(id)).toHaveLength(2);
  });

  it('The server cannot be reached: unreachable, retryable, nothing changed', async () => {
    await start();
    const [id] = await transactionIds();
    vi.spyOn(api, 'sync').mockRejectedValue(
      Object.assign(new Error('down'), { code: 'network-failure' }),
    );
    await expectRefused(
      { transaction_id: id, file_base64: b64(PDF), name: 'a.pdf' },
      /category=unreachable retryable=true/,
    );
  });

  it('A retry during the upload is refused as retryable, then finds the row', async () => {
    await start({ timeoutMs: 400 });
    const [id] = await transactionIds();
    let release = () => undefined as void;
    const held = new Promise<void>(resolve => (release = resolve));
    const real = api.addTransactionAttachment;
    vi.spyOn(api, 'addTransactionAttachment').mockImplementation(async args => {
      await held;
      return real(args);
    });
    const args = { transaction_id: id, file_base64: b64(PDF), name: 'a.pdf' };
    const first = await h.call(TOOL, args);
    expect(first.text).toMatch(/outcome is unknown/);
    const retry = await h.call(TOOL, args);
    expect(retry.text).toMatch(/retryable=true/);
    release();
    await vi.waitFor(async () => expect(await attached(id)).toHaveLength(1));
    const settled = await h.call(TOOL, args);
    expect(settled.json.already_attached).toBe(true);
    expect(await attached(id)).toHaveLength(1);
  });
});

describe('A path is read only inside listed directories', () => {
  it('A listed directory: attached under its base name, the resolved path audited', async () => {
    await start({ dirs: true });
    const [id] = await transactionIds();
    const res = await h.call(TOOL, {
      transaction_id: id,
      path: join(folder, 'a.pdf'),
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.json.text.name).toBe('a.pdf');
    const attempt = auditLines().find(l => l.phase === 'attempt');
    expect(attempt.source_path).toBe(join(folder, 'a.pdf'));
  });

  it('Not configured: refused, saying paths are not enabled', async () => {
    await start();
    const [id] = await transactionIds();
    await expectRefused(
      { transaction_id: id, path: join(folder, 'a.pdf') },
      /not enabled/,
    );
  });

  it('A path outside the folder gets the one refusal, naming nothing', async () => {
    await start({ dirs: true });
    const [id] = await transactionIds();
    mkdirSync(`${folder}-other`);
    writeFileSync(join(`${folder}-other`, 'b.pdf'), PDF);
    const text = await expectRefused(
      { transaction_id: id, path: join(`${folder}-other`, 'b.pdf') },
      /cannot be attached/,
    );
    expect(text).not.toContain(folder);
    rmSync(`${folder}-other`, { recursive: true });
  });
});

describe('The hosted entry reads no file for a caller', () => {
  it('A path to the hosted entry is refused and the file is not opened', async () => {
    await start({ hosted: true, dirs: true });
    const [id] = await transactionIds();
    await expectRefused(
      { transaction_id: id, path: join(folder, 'a.pdf') },
      /send file_base64 or use actual-mcp-bridge/,
    );
  });
});

describe('An attach is audited and not undoable', () => {
  it('The audit lines hold the id, name, type, size and hash, and no content', async () => {
    await start();
    const [id] = await transactionIds();
    const res = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(PDF),
      name: 'a.pdf',
    });
    const lines = auditLines();
    const attempt = lines.find(l => l.phase === 'attempt');
    const outcome = lines.find(l => l.phase === 'outcome');
    expect(attempt).toMatchObject({
      tool: TOOL,
      call_id: res.json.write_id,
      transaction_id: id,
      attachment: {
        name: 'a.pdf',
        mime: 'application/pdf',
        size: PDF.length,
        sha256: createHash('sha256').update(PDF).digest('hex'),
      },
    });
    expect(attempt.source_path).toBeUndefined();
    expect(outcome).toMatchObject({
      call_id: res.json.write_id,
      status: 'ok',
      created: [res.json.attachment_id],
    });
    const raw = readFileSync(h.auditLog, 'utf8');
    expect(raw).not.toContain(b64(PDF));
    expect(raw).not.toContain('synthetic receipt');
  });

  it('Undo is refused: the document is removed in the app', async () => {
    await start();
    const [id] = await transactionIds();
    const res = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(PDF),
      name: 'a.pdf',
    });
    const undo = await h.call('write_undo', { write_id: res.json.write_id });
    expect(undo.isError).toBe(true);
    expect(undo.text).toMatch(/remove the document in the app/);
  });
});

describe('A failed attach is recorded', () => {
  async function expectFailedAfterAttempt(text: RegExp) {
    const [id] = await transactionIds();
    const res = await h.call(TOOL, {
      transaction_id: id,
      file_base64: b64(PDF),
      name: 'a.pdf',
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/retryable=false/);
    expect(res.text).toMatch(text);
    expect(auditLines().find(l => l.phase === 'outcome')).toMatchObject({
      status: 'failed',
    });
    expect(await attached(id)).toEqual([]);
    expect(res.text).not.toContain('synthetic receipt');
  }

  it('The upload fails', async () => {
    await start();
    server.state.failNext = true;
    await expectFailedAfterAttempt(/upload to the sync server failed/);
  });

  it('Storage full', async () => {
    await start();
    server.state.quotaMB = 0;
    await expectFailedAfterAttempt(/document storage is full/);
  });

  it('A lower server limit names it', async () => {
    await start();
    server.state.fileSizeLimitMB = 0;
    await expectFailedAfterAttempt(/limit of 0 MB/);
  });

  it('An engine error thrown after the attempt line', async () => {
    await start();
    vi.spyOn(api, 'addTransactionAttachment').mockRejectedValue(
      new Error('key not loaded'),
    );
    await expectFailedAfterAttempt(/could not attach the document/);
  });
});

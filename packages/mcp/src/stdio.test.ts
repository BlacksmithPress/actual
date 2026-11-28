import { PassThrough } from 'node:stream';

import { vi } from 'vitest';

import { redirectConsoleToStderr, stdioTransport } from './stdio';

it('sends console.log, info and debug to stderr, not stdout', () => {
  const saved = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    error: console.error,
  };
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);
  const error = vi.fn();
  console.error = error;
  try {
    redirectConsoleToStderr();
    console.log('a');
    console.info('b');
    console.debug('c');
    expect(error).toHaveBeenCalledTimes(3);
    expect(stdout).not.toHaveBeenCalled();
  } finally {
    Object.assign(console, saved);
    vi.restoreAllMocks();
  }
});

describe('The attach size limit is a setting', () => {
  it('Ten megabytes over stdio: the read buffer holds a 10 MB file as base64', async () => {
    const stdin = new PassThrough();
    const transport = stdioTransport(
      10 * 1024 * 1024,
      stdin,
      new PassThrough(),
    );
    const received: unknown[] = [];
    const errors: unknown[] = [];
    transport.onmessage = m => received.push(m);
    transport.onerror = e => errors.push(e);
    await transport.start();
    const file = Buffer.alloc(10 * 1024 * 1024, 0x41).toString('base64');
    const line = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'write_attach_document',
        arguments: { transaction_id: 't', file_base64: file, name: 'a.pdf' },
      },
    });
    // In chunks, as a pipe delivers it
    for (let i = 0; i < line.length; i += 64 * 1024) {
      stdin.write(line.slice(i, i + 64 * 1024));
    }
    stdin.write('\n');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(errors).toEqual([]);
    await transport.close();
  });
});

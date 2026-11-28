import type { Readable, Writable } from 'node:stream';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { base64Length } from './attach-file';

/** stdout carries the MCP protocol; anything else writing to it would corrupt it. */
export function redirectConsoleToStderr() {
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
}

/** The stdio transport, its read buffer sized for an attach of `maxBytes` as base64 plus the rest of the message. */
export function stdioTransport(
  maxBytes: number,
  stdin: Readable = process.stdin,
  stdout: Writable = process.stdout,
) {
  return new StdioServerTransport(stdin, stdout, {
    maxBufferSize: base64Length(maxBytes) + 1_000_000,
  });
}

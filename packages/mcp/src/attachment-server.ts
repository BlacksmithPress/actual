import { createServer } from 'http';
import type { AddressInfo } from 'net';

const MB = 1024 * 1024;

/**
 * Tests only: a loopback HTTP server that answers the sync server's
 * sign-in check and its attachment endpoints the way `app-sync.ts` does
 * (limit, quota, stored blob as sent), so the engine's own attach runs end to
 * end over HTTP. It does not sync: tests stub `api.sync`.
 */
export async function startAttachmentServer() {
  const state = {
    blobs: new Map<string, { body: Buffer; encrypted: boolean }>(),
    uploads: 0,
    fileSizeLimitMB: 10,
    quotaMB: 1000,
    /** The next upload answers 500 once. */
    failNext: false,
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const id = String(req.headers['x-actual-attachment-id'] ?? '');
      const body = Buffer.concat(chunks);
      switch (new URL(req.url ?? '/', 'http://x').pathname) {
        case '/account/validate':
          return json(200, {
            status: 'ok',
            data: { validated: true, userId: 'user-1', permission: 'ADMIN' },
          });
        case '/info':
          return json(200, {
            build: { version: 'test' },
            attachments: { fileSizeLimitMB: state.fileSizeLimitMB },
          });
        case '/sync/upload-attachment': {
          state.uploads++;
          if (state.failNext) {
            state.failNext = false;
            return json(500, { status: 'error' });
          }
          if (body.length > state.fileSizeLimitMB * MB) {
            return json(413, {
              reason: 'too-large',
              limitMB: state.fileSizeLimitMB,
            });
          }
          const used = [...state.blobs.values()].reduce(
            (n, b) => n + b.body.length,
            0,
          );
          if (used + body.length > state.quotaMB * MB) {
            return json(413, { reason: 'quota' });
          }
          state.blobs.set(id, {
            body,
            encrypted: req.headers['x-actual-attachment-encrypted'] === 'true',
          });
          return json(200, { status: 'ok' });
        }
        case '/sync/download-attachment': {
          const blob = state.blobs.get(id);
          if (!blob) return json(404, 'attachment-not-found');
          res.writeHead(200);
          return res.end(blob.body);
        }
        case '/sync/delete-attachment':
          state.blobs.delete(id);
          return json(200, { status: 'ok' });
        default:
          return json(404, { status: 'error' });
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

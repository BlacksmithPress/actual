import http from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import net from 'net';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { createTokenLookup } from './api-tokens';
import { base64Length, DEFAULT_ATTACH } from './attach-file';
import { actingUserId } from './connection';
import { createGrantsLookup } from './grants';
import { OAUTH_ENDPOINTS } from './oauth';
import type { OAuthServer } from './oauth';
import type { RemoteConfig } from './remote-config';
import { scrubSecrets } from './sanitize';
import { createServer } from './server';

/**
 * Who is calling. `subject` is the OAuth subject (an id, never a token); the
 * OAuth server supplies it. An API token caller also has its entry's id and expiry.
 */
export type Caller = {
  clientId: string;
  subject?: string;
  tokenId?: string;
  tokenExpiresAt?: string;
};
export type Authenticate = (
  req: IncomingMessage,
) => Caller | null | Promise<Caller | null>;

export type RemoteOptions = {
  authenticate?: Authenticate;
  /** The authorization server: its endpoints are served here and its tokens required. */
  oauth?: OAuthServer;
  /** Receives each access record; the default writes scrubbed JSON lines to stderr. */
  log?: (record: Record<string, unknown>) => void;
  /** The token file's required owner; root (0) unless a test runs unprivileged. */
  tokenOwnerUid?: number;
};

const MAX_BODY_BYTES = 1_000_000;
const LOOPBACK = ['127.0.0.1', '::1', 'localhost'];

/**
 * Endpoints with their own rate-limit counter; every other path shares
 * "other". Each OAuth endpoint (authorize, token, revoke, register, the
 * sign-in callback and the two metadata documents) is listed so a flood on one
 * cannot starve, or hide behind, another.
 */
const RATE_ENDPOINTS = ['/mcp', ...OAUTH_ENDPOINTS];

/**
 * A fixed-window counter per key. Keys must come from a bounded set (never a
 * raw request path); expired windows are dropped once per window, and past
 * `maxKeys` the oldest key is dropped (it only starts a fresh count).
 */
export function createLimiter(
  limit: number,
  windowMs: number,
  maxKeys = Infinity,
) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let nextPrune = 0;
  return (key: string) => {
    const now = Date.now();
    if (now >= nextPrune) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      nextPrune = now + windowMs;
    }
    const known = hits.get(key);
    const hit =
      known && known.resetAt > now
        ? known
        : { count: 0, resetAt: now + windowMs };
    hit.count++;
    if (!known && hits.size >= maxKeys) {
      hits.delete(hits.keys().next().value as string);
    }
    hits.set(key, hit);
    return hit.count <= limit;
  };
}

/** Source keys kept per limiter; a flood of distinct addresses cannot grow it. */
const MAX_SOURCES = 10_000;

const isLoopbackPeer = (addr: string | undefined) =>
  !!addr &&
  (addr === '::1' || addr.replace(/^::ffff:/i, '').startsWith('127.'));

/** An IPv4 or IPv6 address (a port is dropped), the latter cut to its /64 so one host cannot rotate within it. */
function normalizeAddress(raw: string): string | undefined {
  let addr = raw.trim();
  const bracketed = addr.match(/^\[(.+)\](?::\d+)?$/);
  if (bracketed) addr = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(addr)) addr = addr.split(':')[0];
  if (net.isIPv4(addr)) return addr;
  if (!net.isIPv6(addr)) return undefined;
  // A dotted IPv4 tail becomes two hex groups, so every spelling expands alike.
  const dotted = addr.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [, head, ...o] = dotted;
    const n = o.map(Number);
    addr = `${head}${((n[0] << 8) | n[1]).toString(16)}:${((n[2] << 8) | n[3]).toString(16)}`;
  }
  const [head, tail = ''] = addr.split('::');
  const first = head ? head.split(':') : [];
  const last = tail ? tail.split(':') : [];
  const groups = (
    addr.includes('::')
      ? [...first, ...Array(8 - first.length - last.length).fill('0'), ...last]
      : first
  ).map(g => parseInt(g, 16));
  // IPv4-mapped (::ffff:a.b.c.d in any spelling) is the IPv4 address.
  if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
    return [
      groups[6] >> 8,
      groups[6] & 255,
      groups[7] >> 8,
      groups[7] & 255,
    ].join('.');
  }
  return groups
    .slice(0, 4)
    .map(g => g.toString(16))
    .join(':');
}

/**
 * Who sent a request, for the per-source rate limit. Behind the Tailscale
 * Funnel the socket peer is the local proxy, which sets `X-Forwarded-For` to
 * the one real client address (replacing what the caller sent). The last
 * non-empty entry is read as defence in depth, so a proxy that appends is also
 * handled. The header is trusted only from a loopback peer, so a direct caller
 * cannot choose its own key. With no usable address the key is the one shared
 * `loopback`; the caller logs that, as it brings back a shared limit.
 */
export function sourceOf(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
): string {
  if (!isLoopbackPeer(remoteAddress)) {
    return normalizeAddress(remoteAddress ?? '') ?? 'unknown';
  }
  const last = [forwardedFor ?? []]
    .flat()
    .join(',')
    .split(',')
    .filter(e => e.trim())
    .pop();
  return normalizeAddress(last ?? '') ?? 'loopback';
}

/**
 * The coarse group a source belongs to, for the aggregate ceiling: the /24 of
 * an IPv4 address, the /48 of an IPv6 one (sources are already cut to a /64).
 * Other keys (`loopback`, `unknown`) are their own group.
 */
export function prefixOf(source: string): string {
  if (source.includes(':')) return source.split(':').slice(0, 3).join(':');
  if (net.isIPv4(source)) return source.split('.').slice(0, 3).join('.');
  return source;
}

function hostName(header: string | undefined) {
  if (!header) return '';
  // "[::1]:8787" keeps its brackets; "host:8787" loses the port.
  const host = header.startsWith('[')
    ? header.slice(0, header.indexOf(']') + 1)
    : header.split(':')[0];
  return host.toLowerCase();
}

/** Why a body was not read: the status to answer, and whether the client may still be sending. */
class BodyRefused extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly sending: boolean,
  ) {
    super(reason);
  }
}

/**
 * Reads at most `cap` bytes of JSON. Crossing `MAX_BODY_BYTES` calls
 * `onLarge`, which may refuse (429) and returns the time the rest may take
 * (408 after it). Resolves with the value and whether the body was large.
 */
function readBody(req: IncomingMessage, cap: number, onLarge: () => number) {
  return new Promise<{ value: unknown; large: boolean }>((resolve, reject) => {
    let size = 0;
    let large = false;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const chunks: Buffer[] = [];
    const stop = (error: BodyRefused) => {
      done = true;
      clearTimeout(timer);
      chunks.length = 0;
      reject(error);
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > cap) return stop(new BodyRefused(413, 'body-size', true));
      if (!large && size > MAX_BODY_BYTES) {
        large = true;
        try {
          const ms = onLarge();
          timer = setTimeout(
            () => stop(new BodyRefused(408, 'body-timeout', true)),
            ms,
          );
        } catch (error) {
          return stop(error as BodyRefused);
        }
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        resolve({
          value: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          large,
        });
      } catch {
        reject(new BodyRefused(400, 'body', false));
      }
    });
    req.on('error', () => {
      if (!done) stop(new BodyRefused(400, 'body', false));
    });
  });
}

/** How long a refused client still sending may go on before its socket is closed. */
const LINGER_MS = 5_000;

/**
 * Lets a client that is still sending read its refusal: the rest of its body
 * is read and dropped, and the socket half-closed after the answer, never
 * reset (a reset can drop the answer unread). Closed for good after LINGER_MS.
 */
function linger(req: IncomingMessage) {
  const socket = req.socket;
  // Node destroys a `connection: close` socket once the answer is written
  socket.destroySoon = () => void socket.end();
  req.resume();
  setTimeout(() => socket.destroy(), LINGER_MS).unref();
}

/** The only call a body over MAX_BODY_BYTES may be: one attach, never in a batch. */
const isAttachCall = (body: unknown) =>
  !Array.isArray(body) &&
  (body as { method?: unknown })?.method === 'tools/call' &&
  (body as { params?: { name?: unknown } }).params?.name ===
    'write_attach_document';

function send(
  res: ServerResponse,
  status: number,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: http.STATUS_CODES[status] ?? 'Error' }));
}

/** Builds the access recorder: scrubbed JSON lines to stderr unless `log` is set. */
export function createRecorder(
  config: Pick<RemoteConfig, 'secrets'>,
  log?: RemoteOptions['log'],
) {
  return (entry: Record<string, unknown>) => {
    const full = { time: new Date().toISOString(), ...entry };
    if (log) {
      log(full);
    } else {
      process.stderr.write(
        `${scrubSecrets(JSON.stringify(full), config.secrets)}\n`,
      );
    }
  };
}

/**
 * The hosted entry's HTTP listener: stateless streamable HTTP on `/mcp`, with
 * Host, Origin and rate checks ahead of everything else. It serves the stdio
 * `--writes` entry's tools plus `get_sync_status`. Without an `authenticate`
 * hook it refuses a non-loopback address. Returns the unstarted server; the caller listens.
 */
export function createRemoteHttpServer(
  config: RemoteConfig,
  {
    authenticate: customAuthenticate,
    oauth,
    log,
    tokenOwnerUid = 0,
  }: RemoteOptions = {},
) {
  const record = createRecorder(config, log);
  const bearerAuth = oauth ? oauth.authenticate : customAuthenticate;
  // Re-read on every call, so adding or revoking a token needs no restart.
  const tokenFor = config.apiTokensFile
    ? createTokenLookup(
        config.apiTokensFile,
        reason => record({ event: 'api_tokens', reason }),
        { maxDays: config.apiTokenMaxDays ?? 365, ownerUid: tokenOwnerUid },
      )
    : undefined;
  // An `amcp_` bearer goes to the token check only, anything else to OAuth.
  // Only the Authorization header is read: a token in a URL never counts.
  const authenticate: Authenticate | undefined =
    bearerAuth || tokenFor
      ? req => {
          const match = (req.headers.authorization ?? '').match(
            /^bearer (amcp_\S*)$/i,
          );
          if (!match) return bearerAuth ? bearerAuth(req) : null;
          const found = tokenFor?.(match[1]);
          if (!found) return null;
          if (found.expired) {
            record({
              event: 'refused',
              reason: 'token-expired',
              token_id: found.entry.id,
            });
            return null;
          }
          return {
            clientId: found.entry.client,
            subject: config.oauth.idp.account,
            tokenId: found.entry.id,
            tokenExpiresAt: found.entry.expires_at,
          };
        }
      : undefined;
  if (!LOOPBACK.includes(config.listen.host)) {
    if (!authenticate) {
      throw new Error(
        'Without authentication the hosted entry listens on loopback only.',
      );
    }
    // Beyond loopback the Host check is the DNS-rebinding defence: only the
    // public hostname, never a loopback name or a pattern.
    const onlyPublic = oauth
      ? config.allowedHosts.every(h => h === oauth.publicHost)
      : config.allowedHosts.every(
          h => !LOOPBACK.includes(h) && h !== '[::1]' && !h.includes('*'),
        );
    if (config.allowedHosts.length === 0 || !onlyPublic) {
      throw new Error(
        'Beyond loopback the allowed hosts may name only the public hostname.',
      );
    }
  }

  // Checked on every call, so a grant change applies without a restart.
  const grantFor = createGrantsLookup(
    config.grantsFile,
    reason => record({ event: 'grants', reason }),
    config.limits,
  );
  // Per source and endpoint, so one caller cannot use up the limit for Ken.
  const perEndpoint = createLimiter(
    config.rate.perEndpoint,
    config.rate.windowMs,
    MAX_SOURCES,
  );
  // Over all sources in one /24 or /48, per endpoint. Never a global cap: a
  // flood from many prefixes then cannot refuse the signed-in user's sign-in.
  const perPrefix = createLimiter(
    config.rate.perPrefix,
    config.rate.windowMs,
    MAX_SOURCES,
  );
  const perClient = createLimiter(
    config.rate.perClient,
    config.rate.windowMs,
    MAX_SOURCES,
  );
  // Bodies over MAX_BODY_BYTES held now, by client (design D6): bounds memory
  const large = config.largeBodies ?? { maxConcurrent: 2, timeoutMs: 60_000 };
  const largeHeld = new Set<string>();
  // The hosted entry never reads a caller's file
  const attach = { ...(config.attach ?? DEFAULT_ATTACH), hosted: true };
  const attachCap = base64Length(attach.maxBytes) + MAX_BODY_BYTES;
  let warnedUnresolved = false;
  const refuse = (
    res: ServerResponse,
    status: number,
    reason: string,
    client?: string,
    headers: Record<string, string> = {},
  ) => {
    record({ event: 'refused', reason, status, ...(client ? { client } : {}) });
    send(res, status, headers);
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const endpoint = new URL(req.url ?? '/', 'http://localhost').pathname;
    // The limiters are keyed by this bounded value, so a path a client makes up
    // cannot start a fresh counter or grow the maps.
    const rateKey = RATE_ENDPOINTS.includes(endpoint) ? endpoint : 'other';

    if (!config.allowedHosts.includes(hostName(req.headers.host))) {
      return refuse(res, 403, 'host');
    }
    const origin = req.headers.origin;
    if (
      origin !== undefined &&
      !config.allowedOrigins.includes(origin.toLowerCase())
    ) {
      return refuse(res, 403, 'origin');
    }
    const source = sourceOf(
      req.socket.remoteAddress,
      req.headers['x-forwarded-for'],
    );
    // Once per process: a proxy that sends no address puts every caller on one
    // shared key, which would quietly bring back the lockout. No header value.
    if (
      source === 'loopback' &&
      OAUTH_ENDPOINTS.includes(endpoint) &&
      !warnedUnresolved
    ) {
      warnedUnresolved = true;
      record({ event: 'warning', reason: 'source-unresolved', endpoint });
    }
    // A /mcp call with a valid token meets only the per-client limit: the
    // connector arrives from shared egress ranges, so source and prefix
    // counters there could be used up by other people's unauthenticated calls.
    const early =
      authenticate && endpoint === '/mcp' ? await authenticate(req) : undefined;
    if (!early) {
      if (!perEndpoint(`${rateKey}|${source}`)) {
        return refuse(res, 429, 'rate-endpoint', undefined, {
          'retry-after': '60',
        });
      }
      // Only requests the source limit let through count here, so one noisy
      // source cannot use up its neighbours' share.
      if (!perPrefix(`${rateKey}|${prefixOf(source)}`)) {
        return refuse(res, 429, 'rate-prefix', undefined, {
          'retry-after': '60',
        });
      }
    }

    // The authorization server's own endpoints need no token to reach.
    if (oauth && OAUTH_ENDPOINTS.includes(endpoint)) {
      return oauth.handle(req, res);
    }

    let client = 'anonymous';
    let subject = 'anonymous';
    let token: Pick<Caller, 'tokenId' | 'tokenExpiresAt'> = {};
    if (authenticate) {
      // `early` is null when a /mcp check already failed: never check twice.
      const who = early !== undefined ? early : await authenticate(req);
      if (!who) {
        return refuse(
          res,
          401,
          'unauthenticated',
          undefined,
          oauth
            ? {
                'www-authenticate': `Bearer resource_metadata="${oauth.resourceMetadataUrl}"`,
              }
            : {},
        );
      }
      client = who.clientId;
      subject = who.subject ?? 'unknown';
      token = who;
    }
    if (!perClient(`${rateKey}|${client}`)) {
      return refuse(res, 429, 'rate-client', client, { 'retry-after': '60' });
    }

    if (endpoint !== '/mcp') return refuse(res, 404, 'path', client);
    if (req.method !== 'POST') {
      return refuse(res, 405, 'method', client, { allow: 'POST' });
    }

    // Read before the body: only a caller who may attach sends a large one
    const grant = grantFor(subject, client);
    const cap = grant.scopes.includes('transactions:write')
      ? attachCap
      : MAX_BODY_BYTES;
    let body: unknown;
    try {
      const read = await readBody(req, cap, () => {
        if (largeHeld.has(client) || largeHeld.size >= large.maxConcurrent) {
          throw new BodyRefused(429, 'large-body-busy', true);
        }
        largeHeld.add(client);
        res.on('close', () => largeHeld.delete(client));
        record({ event: 'large_body', client });
        return large.timeoutMs;
      });
      if (read.large && !isAttachCall(read.value)) {
        return refuse(res, 413, 'large-body-not-attach', client);
      }
      body = read.value;
    } catch (error) {
      const refused =
        error instanceof BodyRefused
          ? error
          : new BodyRefused(400, 'body', false);
      if (!refused.sending) return refuse(res, 400, 'body', client);
      linger(req);
      return refuse(res, refused.status, refused.reason, client, {
        connection: 'close',
        ...(refused.status === 429 ? { 'retry-after': '60' } : {}),
      });
    }

    // Stateless: a fresh server and transport per request, nothing kept.
    const mcp = createServer(config.secrets, {
      timeoutMs: config.toolTimeoutMs,
      attach,
      auditLog: config.auditLog,
      limits: config.limits,
      identity: {
        user_id: actingUserId(),
        subject,
        ...(token.tokenId ? { token_id: token.tokenId } : {}),
      },
      tokenExpiresAt: token.tokenExpiresAt,
      // The token admits (`budget:read`); the grant decides what a call may do.
      grant: () => grantFor(subject, client),
      client,
      // Name and outcome only: arguments and results can hold budget data.
      onToolCall: (tool, status) =>
        record({
          event: 'tool_call',
          tool,
          status,
          client,
          user_id: actingUserId(),
          subject,
          ...(token.tokenId ? { token_id: token.tokenId } : {}),
        }),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500);
      else res.end();
    });
  });
}

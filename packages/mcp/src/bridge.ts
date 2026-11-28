// `actual-mcp-bridge`: relays stdio JSON-RPC to the hosted entry with an API
// token. It loads no budget and writes no file (openspec: mcp-api-tokens).
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex, Readable, Writable } from 'node:stream';
import tls from 'node:tls';

import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

import {
  attachMaxBytes,
  DEFAULT_ATTACH,
  loadAttachDirs,
  readAttachFile,
} from './attach-file';
import type { AttachDir } from './attach-file';
import { Refusal } from './refusal';

export type BridgeConfig = {
  url: URL;
  token: string;
  timeoutMs: number;
  proxy?: URL;
  /** Replaces the trusted roots; tests only (users set NODE_EXTRA_CA_CERTS). */
  ca?: string;
  /** `write_attach_document` paths: the listed folders and the size limit; none listed refuses every path. */
  attach?: { maxBytes: number; dirs: AttachDir[] };
};

type Message = {
  id?: string | number;
  method?: string;
  params?: { name?: unknown; cursor?: unknown; arguments?: unknown };
  result?: {
    protocolVersion?: unknown;
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
  };
};

type Failure = { category: string; retryable: boolean; text: string };

const LOOPBACK = ['127.0.0.1', '[::1]', 'localhost'];
const READ_METHODS = ['initialize', 'ping', 'tools/list'];
const UNKNOWN = '; the outcome is unknown, check list_writes before retrying';
const ATTACH = 'write_attach_document';
/** How long the bridge reads a file, and waits for a request it put a file in (design D3, D7). */
const FILE_READ_MS = 30_000;
const FILE_WAIT_MS = 120_000;

/** `NO_PROXY`: `*`, a host name or a domain suffix. shortcut: no ports or CIDRs. */
function bypassesProxy(host: string, noProxy = '') {
  return noProxy.split(',').some(entry => {
    const name = entry
      .trim()
      .toLowerCase()
      .replace(/^\*?\./, '');
    return name === '*' || (!!name && `.${host}`.endsWith(`.${name}`));
  });
}

/** Every error has fixed text: no value from the environment is repeated. */
export function loadBridgeConfig(
  env: Record<string, string | undefined>,
): BridgeConfig {
  const url = URL.parse(env.ACTUAL_MCP_URL ?? '');
  const loopback = !!url && LOOPBACK.includes(url.hostname);
  if (
    !url ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.href.includes('?')
  ) {
    throw new Error(
      'ACTUAL_MCP_URL must be an https URL (http only for loopback) with no user or query.',
    );
  }
  const token = env.ACTUAL_MCP_TOKEN ?? '';
  if (!/^amcp_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('ACTUAL_MCP_TOKEN is missing or is not an API token.');
  }
  if (!loopback && env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checks off; unset it.',
    );
  }
  const seconds = env.ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS ?? '35';
  if (!/^\d+$/.test(seconds) || +seconds < 31 || +seconds > 120) {
    throw new Error(
      'ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS must be a whole number from 31 to 120.',
    );
  }
  const config: BridgeConfig = {
    url,
    token,
    timeoutMs: +seconds * 1000,
    attach: { maxBytes: attachMaxBytes(env), dirs: loadAttachDirs(env) },
  };
  const proxy = env.https_proxy || env.HTTPS_PROXY;
  if (
    proxy &&
    !loopback &&
    !bypassesProxy(url.hostname, env.no_proxy || env.NO_PROXY)
  ) {
    const parsed = URL.parse(proxy);
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('HTTPS_PROXY must be an http or https URL.');
    }
    config.proxy = parsed;
  }
  return config;
}

const unbracket = (host: string) => host.replace(/^\[|\]$/g, '');

/** Resolves on `event`; an error or the deadline destroys the socket. */
function ready(socket: net.Socket, event: string, signal: AbortSignal) {
  return new Promise<net.Socket>((resolve, reject) => {
    const abort = () => socket.destroy(new Error('deadline'));
    // Stays for the socket's life, so a late error is never uncaught.
    socket.on('error', reject);
    socket.once(event, () => {
      signal.removeEventListener('abort', abort);
      resolve(socket);
    });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** A `CONNECT` tunnel to the target; the proxy never sees the token. */
function tunnel({ url, proxy, ca }: BridgeConfig, signal: AbortSignal) {
  return new Promise<Duplex>((resolve, reject) => {
    const to = proxy as URL;
    const auth = `${decodeURIComponent(to.username)}:${decodeURIComponent(to.password)}`;
    const request = (to.protocol === 'https:' ? https : http).request({
      method: 'CONNECT',
      host: unbracket(to.hostname),
      port: to.port || (to.protocol === 'https:' ? 443 : 80),
      path: `${url.hostname}:${url.port || 443}`,
      headers: to.username
        ? {
            'proxy-authorization': `Basic ${Buffer.from(auth).toString('base64')}`,
          }
        : {},
      agent: false,
      signal,
      ...(to.protocol === 'https:' ? { rejectUnauthorized: true, ca } : {}),
    });
    request.on('error', reject);
    request.on('connect', (response, socket) => {
      socket.on('error', reject);
      if (response.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new Error('proxy'));
    });
    request.end();
  });
}

/** A connected (and for https, verified) socket. Nothing is sent before it. */
async function connect(config: BridgeConfig, signal: AbortSignal) {
  const { url, ca } = config;
  const host = unbracket(url.hostname);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (url.protocol === 'http:') {
    return ready(net.connect({ host, port }), 'connect', signal);
  }
  const socket = config.proxy ? await tunnel(config, signal) : undefined;
  return ready(
    tls.connect({
      host,
      port,
      socket,
      ca,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: true,
    }),
    'secureConnect',
    signal,
  );
}

/**
 * One POST on its own connection. `node:http` follows no redirect.
 * shortcut: a TLS handshake per message; pool connections if latency matters,
 * minding that a stale pooled socket turns a write into "outcome unknown".
 */
function post(
  config: BridgeConfig,
  socket: net.Socket,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request(
      {
        method: 'POST',
        path: config.url.pathname,
        createConnection: () => socket,
        headers: {
          ...headers,
          host: config.url.host,
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          accept: 'application/json, text/event-stream',
          connection: 'close',
        },
        signal,
      },
      response => {
        const status = response.statusCode ?? 0;
        // Only a 200 body is used; no other body is ever read.
        if (status !== 200) {
          resolve({ status, body: '' });
          return socket.destroy();
        }
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => (text += chunk));
        response.on('error', reject);
        response.on('close', () => {
          if (response.complete) resolve({ status, body: text });
          else reject(new Error('truncated'));
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** The messages of a valid JSON-RPC line or batch, else undefined. */
function parse(value: unknown): Message[] | undefined {
  const list: unknown[] = Array.isArray(value) ? value : [value];
  return list.length &&
    list.every(item => JSONRPCMessageSchema.safeParse(item).success)
    ? (list as Message[])
    : undefined;
}

const isRequest = (m: Message) => m.method !== undefined && m.id !== undefined;

/**
 * The answers in a 200 body, only if every request got one.
 * shortcut: JSON bodies only, as the hosted entry sends; read SSE if it streams.
 */
function answersTo(requests: Message[], body: string) {
  try {
    const answers = parse(JSON.parse(body));
    const all = requests.every(request =>
      answers?.some(a => a.method === undefined && a.id === request.id),
    );
    return all ? answers : undefined;
  } catch {
    return undefined;
  }
}

function refusalFor(status: number): Failure | undefined {
  const refused = (text: string, retryable = false) => ({
    category: 'refused',
    retryable,
    text,
  });
  if (status === 401) {
    return {
      category: 'session_expired',
      retryable: false,
      text: 'token revoked or expired',
    };
  }
  if (status === 429) return refused('rate limited; retry later', true);
  if (status === 408) {
    return refused('the server stopped waiting for the request; retry', true);
  }
  if (status === 413) {
    return refused(
      'the request is too large for the server (the attach limit, or a token that may not write)',
    );
  }
  if (status >= 300 && status < 400) {
    return refused(
      'the server answered with a redirect, which is not followed',
    );
  }
  // The hosted entry's other 4xx answers all come before any tool runs.
  if (status >= 400 && status < 500) {
    return refused('the server refused the request');
  }
  return undefined;
}

/** Serves until `input` ends and every request in flight is answered. */
export function runBridge(
  config: BridgeConfig,
  input: Readable,
  output: Writable,
  log: (line: string) => void,
) {
  let readTools = new Set<string>();
  let protocolVersion: string | undefined;
  const send = (line: string) => void output.write(`${line}\n`);

  const isRead = ({ method = '', params }: Message) =>
    READ_METHODS.includes(method) ||
    (method === 'tools/call' &&
      typeof params?.name === 'string' &&
      !params.name.startsWith('write_') &&
      readTools.has(params.name));

  function learn(requests: Message[], answers: Message[]) {
    for (const request of requests) {
      const result = answers.find(a => a.id === request.id)?.result;
      if (request.method === 'initialize') {
        const version = result?.protocolVersion;
        if (typeof version === 'string' && /^[\d-]+$/.test(version)) {
          protocolVersion = version;
        }
      }
      if (request.method === 'tools/list' && Array.isArray(result?.tools)) {
        // A later page adds to the list; a first page replaces it.
        if (!request.params?.cursor) readTools = new Set();
        for (const tool of result.tools) {
          if (tool?.annotations?.readOnlyHint === true) {
            readTools.add(tool.name);
          }
        }
      }
    }
  }

  /** The line to write back, or how it failed. */
  async function exchange(
    line: string,
    messages: Message[],
    timeoutMs = config.timeoutMs,
  ): Promise<string | Failure> {
    const requests = messages.filter(isRequest);
    const read = messages.every(isRead);
    // One limit for the call, the retry included.
    const signal = AbortSignal.timeout(timeoutMs);
    const headers: Record<string, string> = protocolVersion
      ? { 'mcp-protocol-version': protocolVersion }
      : {};
    for (let attempt = 1; ; attempt++) {
      let socket: net.Socket;
      try {
        socket = await connect(config, signal);
      } catch {
        return {
          category: 'unreachable',
          retryable: true,
          text: 'could not connect to the server; nothing was sent',
        };
      }
      try {
        const { status, body } = await post(
          config,
          socket,
          line,
          headers,
          signal,
        );
        const refusal = refusalFor(status);
        if (refusal) return refusal;
        if (!requests.length && status >= 200 && status < 300) return '';
        const answers = status === 200 ? answersTo(requests, body) : undefined;
        if (answers) {
          learn(requests, answers);
          // Unchanged but for JSON whitespace, which stdio cannot carry.
          return body.replace(/[\r\n]+/g, ' ').trim();
        }
      } catch {
        // A drop or the deadline: told apart below.
      } finally {
        socket.destroy();
      }
      if (signal.aborted) {
        return {
          category: 'timeout',
          retryable: read,
          text: `no answer within the time limit${read ? '' : UNKNOWN}`,
        };
      }
      if (!read || attempt === 2) {
        return {
          category: 'unreachable',
          retryable: read,
          text: `no usable answer from the server${read ? '' : UNKNOWN}`,
        };
      }
    }
  }

  /**
   * The one change the bridge makes to a message (design D4): an attach
   * call's `path` becomes the file's bytes. Undefined when there is none.
   */
  async function withFile(
    value: unknown,
    messages: Message[],
  ): Promise<string | Failure | undefined> {
    const carries = (m: Message) =>
      m.method === 'tools/call' &&
      m.params?.name === ATTACH &&
      typeof m.params.arguments === 'object' &&
      m.params.arguments !== null &&
      'path' in m.params.arguments;
    if (!messages.some(carries)) return undefined;
    const refused = (text: string): Failure => ({
      category: 'refused',
      retryable: false,
      text: `${text.replace(/ Nothing changed\.$/, '')}; nothing was sent`,
    });
    // The hosted entry would refuse the large batch after the file had left
    if (Array.isArray(value)) {
      return refused('a path to attach must be sent alone, not in a batch');
    }
    const message = messages[0];
    const { path, ...args } = message.params?.arguments as Record<
      string,
      unknown
    >;
    if ('file_base64' in args || typeof path !== 'string') {
      return refused('give exactly one of file_base64 and path');
    }
    const { maxBytes, dirs } = config.attach ?? DEFAULT_ATTACH;
    try {
      const file = await readAttachFile(path, dirs, maxBytes, FILE_READ_MS);
      return JSON.stringify({
        ...message,
        params: {
          ...message.params,
          arguments: {
            ...args,
            file_base64: Buffer.from(file.data).toString('base64'),
            name: args.name ?? file.name,
          },
        },
      });
    } catch (error) {
      // The reader's refusals are fixed text naming no path; anything else is not shown
      return refused(
        error instanceof Refusal ? error.message : 'the file could not be read',
      );
    }
  }

  async function relay(line: string) {
    let value: unknown;
    let code = -32700;
    try {
      value = JSON.parse(line);
      code = -32600;
    } catch {
      // `value` stays undefined.
    }
    const messages = value === undefined ? undefined : parse(value);
    if (!messages) {
      const text = code === -32700 ? 'Parse error' : 'Invalid Request';
      return send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code, message: text },
        }),
      );
    }
    const substituted = await withFile(value, messages);
    const result =
      substituted === undefined
        ? await exchange(line, messages)
        : typeof substituted === 'string'
          ? await exchange(substituted, messages, FILE_WAIT_MS)
          : substituted;
    if (typeof result === 'string') {
      if (result && messages.some(isRequest)) send(result);
      return;
    }
    const errors = messages.filter(isRequest).map(request => {
      const tool =
        request.method === 'tools/call' ? request.params?.name : undefined;
      const name = typeof tool === 'string' ? tool : request.method;
      const text = `${name}: category=${result.category} retryable=${result.retryable} ${result.text}`;
      return {
        jsonrpc: '2.0',
        id: request.id,
        // A tool failure is a tool result, as on the hosted entry.
        ...(request.method === 'tools/call'
          ? { result: { isError: true, content: [{ type: 'text', text }] } }
          : { error: { code: -32000, message: text } }),
      };
    });
    if (!errors.length) {
      return log(
        `actual-mcp-bridge: a message was not delivered (category=${result.category}).`,
      );
    }
    send(JSON.stringify(Array.isArray(value) ? errors : errors[0]));
  }

  return new Promise<void>(resolve => {
    const pending = new Set<Promise<void>>();
    let buffer = '';
    // Split on "\n" only: readline also splits on U+2028, legal inside JSON.
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const task = relay(line.replace(/\r$/, '')).catch(() =>
          log('actual-mcp-bridge: a message could not be handled.'),
        );
        pending.add(task);
        void task.finally(() => pending.delete(task));
      }
    });
    input.on('end', () => void Promise.all(pending).then(() => resolve()));
  });
}

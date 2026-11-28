// Reads a document a caller names by `path`, for `write_attach_document` on
// the stdio entry and in the bridge (openspec: mcp-attach-document, design
// D3). Only Node and the pure type sniff: the bridge loads no budget engine.
import { constants, opendirSync, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  delimiter,
  isAbsolute,
  parse,
  relative,
  sep,
} from 'node:path';

import { detectAttachmentType } from '@actual-app/core/shared/attachments';

import { Refusal } from './refusal';

const MB = 1024 * 1024;

/** The one refusal for every path that may not be read: it names nothing. */
export const PATH_REFUSED =
  'That path cannot be attached: it must be a regular file with one link, inside a folder listed in ACTUAL_MCP_ATTACH_DIRS. Nothing changed.';
export const PATHS_OFF =
  'Attaching by path is not enabled here: ACTUAL_MCP_ATTACH_DIRS lists no folder. Nothing changed.';
const DIRS_INVALID =
  'ACTUAL_MCP_ATTACH_DIRS must list absolute folders that exist and can be opened; none may be the filesystem root, the home directory or a folder containing it.';

export type AttachDir = { given: string; real: string };

/** Where `write_attach_document` may read from and how large a document may be. */
export type AttachOptions = {
  /** `ACTUAL_MCP_ATTACH_MAX_MB` in bytes. */
  maxBytes: number;
  /** Listed folders for `path` (stdio only); empty refuses every path. */
  dirs: AttachDir[];
  /** The hosted entry: `path` is refused whatever `dirs` says. */
  hosted?: boolean;
};

/** 10 MB, and no folder listed: every path refused. */
export const DEFAULT_ATTACH: AttachOptions = { maxBytes: 10 * MB, dirs: [] };

export type AttachFile = {
  data: Uint8Array;
  name: string;
  mime: string;
  /** The resolved path, for the stdio audit line only. */
  resolved: string;
};

type Env = Record<string, string | undefined>;

/** `ACTUAL_MCP_ATTACH_MAX_MB` in bytes: default 10, a whole number from 1 to 25. */
export function attachMaxBytes(env: Env) {
  const value = env.ACTUAL_MCP_ATTACH_MAX_MB;
  if (value === undefined) return 10 * MB;
  if (!/^\d+$/.test(value) || +value < 1 || +value > 25) {
    throw new Error(
      'ACTUAL_MCP_ATTACH_MAX_MB must be a whole number of megabytes from 1 to 25.',
    );
  }
  return +value * MB;
}

/** The base64 length of a file of `bytes`. */
export const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

const identity = (path: string) => {
  const { dev, ino } = statSync(path);
  return `${dev}:${ino}`;
};

/** The root, the home directory and every folder between, by file identity. */
function broadIdentities() {
  const found = new Set<string>();
  let at = realpathSync.native(homedir());
  for (;;) {
    found.add(identity(at));
    if (at === parse(at).root) return found;
    at = parse(at).dir;
  }
}

/** A listed folder's resolved path now, or undefined when it may admit nothing. */
function resolveDir(given: string, broad = broadIdentities()) {
  try {
    const real = realpathSync.native(given);
    if (!statSync(real).isDirectory() || broad.has(identity(real))) return;
    return real;
  } catch {
    return undefined;
  }
}

/**
 * The listed folders; unset or empty lists none (paths refused). A folder
 * that is relative, cannot be opened as a directory (missing, or blocked by
 * macOS privacy protection) or is too broad stops the start, with fixed text.
 */
export function loadAttachDirs(env: Env): AttachDir[] {
  const entries = (env.ACTUAL_MCP_ATTACH_DIRS ?? '')
    .split(delimiter)
    .filter(Boolean);
  const broad = entries.length ? broadIdentities() : new Set<string>();
  return entries.map(given => {
    const real = isAbsolute(given) ? resolveDir(given, broad) : undefined;
    try {
      if (!real) throw new Error();
      opendirSync(real).closeSync();
    } catch {
      throw new Error(DIRS_INVALID);
    }
    return { given, real };
  });
}

/** Strictly inside a listed folder, compared by path segments. */
function inside(path: string, dirs: string[]) {
  return dirs.some(dir => {
    const rel = relative(dir, path);
    return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
  });
}

export const tooLarge = (maxBytes: number) =>
  new Refusal(
    `The document is larger than ${maxBytes / MB} MB, the attach limit. Nothing changed.`,
  );

/** Refuses content that is not an accepted type or is over the limit; the text never repeats it. */
export function checkContent(data: Uint8Array, maxBytes: number) {
  if (data.length > maxBytes) throw tooLarge(maxBytes);
  const mime = detectAttachmentType(data);
  if (mime === 'heic') {
    throw new Refusal(
      'HEIC images cannot be attached; convert it to JPEG first. Nothing changed.',
    );
  }
  if (mime === null) {
    throw new Refusal(
      'The document is not a PDF, JPEG, PNG or WebP file (judged by its content, not its name). Nothing changed.',
    );
  }
  return mime;
}

/** Opens, checks and reads the file once; anything not allowed is PATH_REFUSED. */
async function readConfined(path: string, dirs: AttachDir[], maxBytes: number) {
  const allowed = () => dirs.flatMap(d => resolveDir(d.given) ?? []);
  let real: string;
  try {
    if (!isAbsolute(path) || path.includes('\0')) throw new Error();
    real = realpathSync.native(path);
    if (!inside(real, allowed())) throw new Error();
  } catch {
    throw new Refusal(PATH_REFUSED);
  }
  let handle;
  try {
    handle = await open(
      real,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw new Refusal(PATH_REFUSED);
  }
  try {
    const st = await handle.stat();
    // A second link would bring an outside file in
    if (!st.isFile() || st.nlink !== 1) throw new Refusal(PATH_REFUSED);
    try {
      // Swapped between the check and the open: refuse
      const again = realpathSync.native(path);
      const now = statSync(again);
      if (
        again !== real ||
        now.dev !== st.dev ||
        now.ino !== st.ino ||
        !inside(again, allowed())
      ) {
        throw new Error();
      }
    } catch {
      throw new Refusal(PATH_REFUSED);
    }
    if (st.size > maxBytes) throw tooLarge(maxBytes);
    // At most the limit plus one byte, whatever the file grew to since the stat
    const data = Buffer.alloc(maxBytes + 1);
    let length = 0;
    let bytesRead = 1;
    while (bytesRead > 0 && length < data.length) {
      ({ bytesRead } = await handle
        .read(data, length, data.length - length, length)
        .catch(() => {
          throw new Refusal(PATH_REFUSED);
        }));
      length += bytesRead;
    }
    const content = new Uint8Array(data.subarray(0, length));
    return {
      data: content,
      name: basename(real),
      mime: checkContent(content, maxBytes),
      resolved: real,
    };
  } finally {
    void handle.close().catch(() => undefined);
  }
}

/**
 * Reads `path` under the folder rules (design D3) within `timeoutMs`; a cloud
 * placeholder can block while it downloads, and is then refused like any other.
 */
export async function readAttachFile(
  path: string,
  dirs: AttachDir[],
  maxBytes: number,
  timeoutMs: number,
): Promise<AttachFile> {
  if (dirs.length === 0) throw new Refusal(PATHS_OFF);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Refusal(PATH_REFUSED)), timeoutMs);
  });
  try {
    return await Promise.race([readConfined(path, dirs, maxBytes), late]);
  } finally {
    clearTimeout(timer);
  }
}

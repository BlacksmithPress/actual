import { createHash } from 'crypto';

import * as api from '@actual-app/api';
import { z } from 'zod';

import {
  base64Length,
  checkContent,
  readAttachFile,
  tooLarge,
} from '#attach-file';
import type { AttachOptions } from '#attach-file';
import { failure, Refusal } from '#refusal';
import { withText } from '#sanitize';
import { syncNow } from '#sync';

import type { RegisterWriteTool } from './shared';
import { id, loggedWrite, requireIds, stderrLine } from './shared';

const TOOL = 'write_attach_document';
const NOTHING = 'Nothing changed.';
const NOT_ATTACHED = 'Nothing was attached.';
const MB = 1024 * 1024;

// No control or format characters (U+202E), no path separators
const BAD_NAME = /[\p{Cc}\p{Cf}/\\]/u;
// One character class, never a group: a 14 MB string must not overflow the regex stack
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function requireName(name: string) {
  if (name.length < 1 || name.length > 200 || BAD_NAME.test(name)) {
    throw new Refusal(
      `name must be 1 to 200 characters, with no control or format characters and no / or \\. ${NOTHING}`,
    );
  }
}

/** The engine's refusal, in fixed text; the number is the sync server's limit. */
function engineRefusal(error: string, limitMB?: number) {
  const why: Record<string, string> = {
    'too-large': `The document is over the sync server's limit of ${Number.isFinite(limitMB) ? limitMB : '?'} MB.`,
    quota: "The budget's document storage is full.",
    'needs-sync-server': 'Documents need a sync server; this budget has none.',
    'unsupported-type':
      'The document is not a PDF, JPEG, PNG or WebP file (judged by its content).',
    heic: 'HEIC images cannot be attached; convert it to JPEG first.',
  };
  return failure(
    `${why[error] ?? 'The upload to the sync server failed.'} ${NOT_ATTACHED}`,
    'refused',
    false,
  );
}

export function registerAttachmentWriteTools(
  tool: RegisterWriteTool,
  attach: AttachOptions,
) {
  tool(
    'write_attach_document',
    `Attach a document (a receipt or invoice: PDF, JPEG, PNG or WebP, judged by its content; at most ${attach.maxBytes / MB} MB; HEIC refused) to a transaction, as the app does; a split line's goes to its parent. Give exactly one of path or file_base64. path is an absolute path to a file in a folder the operator listed in ACTUAL_MCP_ATTACH_DIRS, read only by the local server or actual-mcp-bridge (the hosted entry refuses it); name defaults to the file's name. file_base64 is the document itself, for programs and small files, and needs name. The same content already on the transaction returns its attachment_id with already_attached true and writes nothing. Returns attachment_id, the owning transaction_id, name, mime, size and already_attached.`,
    {
      transaction_id: id,
      file_base64: z.string().optional(),
      path: z.string().max(4096).optional(),
      name: z.string().optional(),
    },
    async ({ transaction_id, file_base64, path, name: given }, auditLog) => {
      if ((file_base64 === undefined) === (path === undefined)) {
        throw new Refusal(
          `Give exactly one of file_base64 and path. ${NOTHING}`,
        );
      }
      if (given !== undefined) requireName(given);
      let data: Uint8Array;
      let mime: string;
      let name: string;
      let source: string | undefined;
      if (file_base64 !== undefined) {
        if (given === undefined) {
          throw new Refusal(`name is required with file_base64. ${NOTHING}`);
        }
        // Checked before decoding, so an oversized string is never decoded
        if (file_base64.length > base64Length(attach.maxBytes)) {
          throw tooLarge(attach.maxBytes);
        }
        if (file_base64.length % 4 !== 0 || !BASE64.test(file_base64)) {
          throw new Refusal(`file_base64 is not valid base64. ${NOTHING}`);
        }
        data = new Uint8Array(Buffer.from(file_base64, 'base64'));
        mime = checkContent(data, attach.maxBytes);
        name = given;
      } else {
        if (attach.hosted) {
          throw new Refusal(
            `This server cannot read files: send file_base64 or use actual-mcp-bridge, which reads a path on your computer. ${NOTHING}`,
          );
        }
        const file = await readAttachFile(
          path as string,
          attach.dirs,
          attach.maxBytes,
          30_000,
        );
        ({ data, mime } = file);
        name = given ?? file.name;
        requireName(name);
        source = file.resolved;
      }

      // So a copy attached on another device counts (design D8)
      try {
        await syncNow();
      } catch {
        throw failure(
          `Could not sync before attaching, so a copy already attached elsewhere could not be seen. ${NOTHING} Try again.`,
          'unreachable',
          true,
        );
      }
      const row = (
        await requireIds('transactions', [transaction_id], ['parent_id'])
      ).get(transaction_id) as { parent_id: string | null };
      const owner = row.parent_id ?? transaction_id;
      const sha256 = createHash('sha256').update(data).digest('hex');
      const { data: same } = (await api.runQuery(
        api
          .q('transaction_attachments')
          .filter({ transaction_id: owner, sha256 })
          .select(['id', 'name', 'mime', 'size'])
          .limit(1),
      )) as {
        data: Array<{ id: string; name: string; mime: string; size: number }>;
      };
      if (same[0]) {
        return withText(
          {
            attachment_id: same[0].id,
            transaction_id: owner,
            mime: same[0].mime,
            size: same[0].size,
            already_attached: true,
          },
          { name: same[0].name },
        );
      }

      const document = { name, mime, size: data.length, sha256 };
      let attachmentId = '';
      return loggedWrite(
        auditLog,
        TOOL,
        {
          ids: [owner],
          changes: [],
          transaction_id: owner,
          attachment: document,
          ...(source ? { source_path: source } : {}),
        },
        async () => {
          let result;
          try {
            result = await api.addTransactionAttachment({
              transactionId: owner,
              name,
              data,
            });
          } catch (error) {
            stderrLine(auditLog, `${TOOL} engine error`, error);
            throw failure(
              `The engine could not attach the document. ${NOT_ATTACHED}`,
              undefined,
              false,
            );
          }
          if ('error' in result) {
            throw engineRefusal(result.error, result.limitMB);
          }
          attachmentId = result.attachment.id;
          return { applied: [owner], created: [attachmentId] };
        },
        async () =>
          withText(
            {
              attachment_id: attachmentId,
              transaction_id: owner,
              mime,
              size: data.length,
              already_attached: false,
            },
            { name },
          ),
      );
    },
    { scopes: ['transactions:write'], strict: true },
  );
}

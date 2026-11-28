import { randomUUID } from 'crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { RegisterTool } from '#tools/read/shared';

import { DEFAULT_ATTACH } from './attach-file';
import type { AttachOptions } from './attach-file';
import { appendAudit } from './audit';
import type { AuditIdentity, Identity } from './audit';
import { actingUserId } from './connection';
import type { Grant } from './grants';
import { DEFAULT_LIMITS } from './limits';
import type { Limits } from './limits';
import { classify, failure, Refusal } from './refusal';
import { DATA_NOTE, scrubSecrets } from './sanitize';
import { registerSyncStatusTool } from './sync';
import { registerAccountTools } from './tools/read/accounts';
import { registerAttachmentTools } from './tools/read/attachments';
import { registerCalendarTools } from './tools/read/calendars';
import { registerCoreTools } from './tools/read/core';
import { registerPaycheckTools } from './tools/read/paychecks';
import { registerReconciliationTools } from './tools/read/reconciliation';
import { declaration } from './tools/write/declarations';
import { registerWriteTools } from './tools/write/register';
import type { Access, CallState, WriteLog } from './tools/write/shared';
import { registerUndoTools } from './tools/write/undo';
import { version } from './version';
import { withWriteLock } from './write-lock';

const READ_NOTE = ` Read-only. ${DATA_NOTE}`;
const writeNote = (limits: Limits) =>
  ` Changes the budget; ids only, at most ${limits.maxRows} rows (budget cells: ${limits.maxCells}) by default, every write is audit-logged first. ${DATA_NOTE}`;
const READ: Access = { scopes: ['budget:read'] };
const READ_ONLY: Grant = { scopes: ['budget:read'], confirm_destructive: true };

export type ServerOptions = {
  /** The audit log: write lines and `refused` lines go here first. */
  auditLog?: string;
  /** Written on every audit line; defaults to the connection's user id and subject `local` (stdio). */
  identity?: Identity;
  /** The connection's grant, looked up on every call; `budget:read` when not given. */
  grant?: () => Grant;
  /** The OAuth client id, which a destructive tool's `confirm` is bound to; `local` on stdio. */
  client?: string;
  /** The write limits (server settings); the defaults when not given. */
  limits?: Limits;
  /** Called with a tool's name and outcome, never its arguments or result (the hosted entry's access record). */
  onToolCall?: (tool: string, status: 'ok' | 'error') => void;
  /** The call time bound in ms (`ACTUAL_MCP_TOOL_TIMEOUT_SECONDS`); 30 s when not given. */
  timeoutMs?: number;
  /** The caller's API token expiry, shown by `get_sync_status`; absent for OAuth and stdio. */
  tokenExpiresAt?: string;
  /** Why the budget can't be used yet (stdio while loading); every tool but `get_sync_status` fails with it. */
  notReady?: () => Refusal | undefined;
  /** `write_attach_document`: the size limit and where a `path` may be read; paths refused when not given. */
  attach?: AttachOptions;
};

/** Reached the bound before the attempt line: nothing was or will be written. */
const notStarted = () =>
  failure(
    'The call did not finish within its time bound and wrote nothing. Nothing changed.',
    'timeout',
    true,
  );

/** Reached the bound after the attempt line: the engine call may still apply. */
const unknownOutcome = (writeId: string, resendable = false) =>
  failure(
    `The write started but did not finish within its time bound, so its outcome is unknown. ${
      resendable
        ? `Resend the same batch: rows already created are skipped (write_id ${writeId}).`
        : `Look up write_id ${writeId} in list_writes before trying again.`
    }`,
    'timeout',
    resendable,
  );

const detailOf = (error: unknown) =>
  error instanceof Error ? error.message : JSON.stringify(error);

export function createServer(
  secrets: string[] = [],
  {
    auditLog,
    identity,
    grant: grantOf = () => READ_ONLY,
    client = 'local',
    limits = DEFAULT_LIMITS,
    onToolCall,
    timeoutMs = 30_000,
    notReady,
    tokenExpiresAt,
    attach = DEFAULT_ATTACH,
  }: ServerOptions = {},
) {
  const server = new McpServer({ name: 'actual-budget', version });
  const scrub = (m: string) => scrubSecrets(m, secrets);
  const WRITE_NOTE = writeNote(limits);

  // Every tool goes through here: the grant is checked before `fn` runs.
  // Amounts are integer minor units (cents).
  const register =
    (suffix: string) =>
    <S extends z.ZodRawShape>(
      name: string,
      description: string,
      shape: S,
      fn: (args: z.infer<z.ZodObject<S>>, log: WriteLog) => Promise<unknown>,
      access: Access,
    ) => {
      if (access.scopes.length === 0) {
        throw new Error(`${name} declares no scope.`);
      }
      // Every write tool says whether write_undo reverses it (design D4)
      const declared = suffix === WRITE_NOTE ? declaration(name) : '';
      if (declared === undefined) {
        throw new Error(`${name} is not declared undoable or not undoable.`);
      }
      const callback = async (
        args: z.infer<z.ZodObject<S>>,
      ): Promise<CallToolResult> => {
        const call: CallState = { expired: false };
        const callId = randomUUID();
        const work = (async () => {
          // Before the scope check: a server not ready opens and logs nothing
          const gate = name === 'get_sync_status' ? undefined : notReady?.();
          if (gate) throw gate;
          // Read per call: on stdio the user id is known only once loaded
          const who = identity ?? { user_id: actingUserId(), subject: 'local' };
          const grant = grantOf();
          const audited: AuditIdentity = {
            ...who,
            client,
            scopes: grant.scopes,
            ...(grant.fingerprint ? { grant: grant.fingerprint } : {}),
          };
          const missing = access.scopes.filter(s => !grant.scopes.includes(s));
          if (missing.length > 0) {
            try {
              if (auditLog) {
                appendAudit(
                  auditLog,
                  { tool: name, phase: 'refused', missing },
                  audited,
                );
              }
            } catch {
              // Best effort: the refusal stands without its line.
            }
            throw new Refusal(
              `${name} needs ${access.scopes.join(' ')}; missing ${missing.join(' ')}; this connection was granted ${grant.scopes.join(' ') || 'nothing'}. Nothing changed.`,
            );
          }
          const run = () => {
            // It waited past its bound for the write lock: never start
            if (call.expired) throw notStarted();
            return fn(args, {
              // No audit log means no write can run: appending to '' fails.
              path: auditLog ?? '',
              scrub,
              identity: audited,
              grant,
              client,
              limits,
              args,
              destructive: Boolean(access.destructive),
              call,
            });
          };
          // One write at a time per process: the before-read, the attempt line
          // and the write sit inside one lock, so a logged before is never stale.
          // The lock is held until the engine call settles, never released by the bound.
          return suffix === WRITE_NOTE ? withWriteLock(run, timeoutMs) : run();
        })();
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            call.expired = true;
            reject(
              call.writing
                ? unknownOutcome(call.writing, call.resendable)
                : notStarted(),
            );
          }, timeoutMs);
        });
        try {
          const result = await Promise.race([work, deadline]);
          onToolCall?.(name, 'ok');
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  note: DATA_NOTE,
                  ...(result as object),
                }),
              },
            ],
          };
        } catch (error) {
          if (call.expired) {
            // The late result is discarded: one fixed line, never its data
            const late = `${name} finished after its time bound (call ${call.writing ?? callId})`;
            work.then(
              () => process.stderr.write(`${late}: ok\n`),
              (e: unknown) =>
                process.stderr.write(
                  `${late}: failed: ${scrub(detailOf(e))}\n`,
                ),
            );
          }
          onToolCall?.(name, 'error');
          // Fixed text to the model; details (scrubbed) go to stderr only.
          process.stderr.write(`${name} failed: ${scrub(detailOf(error))}\n`);
          const { category, retryable } = classify(error);
          // A refusal's message is fixed text of ours, never budget data.
          const reason = error instanceof Refusal ? ` ${error.message}` : '';
          // A write that appended its attempt line is never retryable (design
          // D4), except a timed-out one that is safe to resend
          const safe = !call.writing || (call.expired && call.resendable);
          const why = `${category ? `category=${category} ` : ''}retryable=${retryable && safe}`;
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `${name} failed. ${why}.${reason} See the server log.`,
              },
            ],
          };
        } finally {
          clearTimeout(timer);
        }
      };
      // The SDK's generic callback type can't be inferred through our wrapper.
      server.registerTool(
        name,
        {
          description: `${description}${declared ? ` ${declared}` : ''}${suffix} Needs: ${access.scopes.join(' ')}.`,
          inputSchema: (access.strict ? z.object(shape).strict() : shape) as S,
          annotations: {
            readOnlyHint: access === READ,
            destructiveHint: Boolean(access.destructive),
          },
        },
        callback as unknown as ToolCallback<S>,
      );
    };

  const read = register(READ_NOTE);
  const tool: RegisterTool = (name, description, shape, fn) =>
    read(name, description, shape, fn, READ);
  registerCoreTools(tool);
  // Fork read tools, split by area (tools/read/*)
  registerPaycheckTools(tool);
  registerCalendarTools(tool);
  registerAccountTools(tool);
  registerReconciliationTools(tool, limits);
  registerAttachmentTools(tool);
  registerSyncStatusTool(tool, tokenExpiresAt);

  // Write tools on every entry; the grant decides which calls succeed (tools/write/*)
  const writeTool = register(WRITE_NOTE);
  registerWriteTools(writeTool, limits, attach);
  registerUndoTools(writeTool, (name, description, shape, fn) =>
    read(name, description, shape, fn, READ),
  );

  return server;
}

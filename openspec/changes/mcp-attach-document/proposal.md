# Proposal

## Why

Story sc-2665, in epic 1550. Transactions imported from Monarch lost their attachments, and the MCP can only list attachment metadata, so an assistant cannot restore them. Ken wants the MCP to attach a receipt: PDF and JPEG at least, from a local file path or base64. This reverses "API write access" as not planned in the attachments work.

## What Changes

- **One tool, `write_attach_document`** (`transactions:write`): a transaction id and one of `file_base64` or `path`, plus `name`. Returns `attachment_id`. The app's rules apply: PDF, JPEG, PNG or WebP by content, 10 MB, HEIC refused.
- **The app's own attach.** It calls the engine handler `transaction-attachment-add` through a new API method, `addTransactionAttachment`, so encryption, upload, the synced row and split-parent ownership are the app's.
- **Paths are opt-in and confined.** A path is read only on a local entry (stdio `--writes`, or `actual-mcp-bridge`), only inside a directory the operator listed in `ACTUAL_MCP_ATTACH_DIRS` (default: none). The hosted entry never reads its own disk.
- **The bridge reads the file** and sends it to the hosted entry as base64. This is the one exception to forwarding arguments unchanged.
- **Larger bodies for this call only:** the hosted `/mcp` 1 MB cap stays for everything else.
- **Repeats are safe:** content already attached to the transaction returns the existing id and uploads nothing.
- **Audited, not undoable** (removal is done in the app).

Mobile scope: none. MCP and API have no UI; documents attached this way show on desktop and phone as any other.

Not in this change: removing or opening a document over MCP (sc-4491), fetching a URL, several files in one call, duplicate detection in the app or the API, HEIC conversion, the Monarch backfill (sc-2666).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `transaction-attachments`: attaching over the API and MCP; the metadata tool's "shall not attach" is scoped to that tool.
- `mcp-server`: the tool, its inputs, path rules, size limits, audit and undo declaration; the bridge reads a path.
- `api-fork-handlers`: `addTransactionAttachment`.

## Impact

- **Code:** `packages/api/methods.ts`; `packages/loot-core/src/server/attachments/app.ts` (read-only refusal); `packages/mcp` (`tools/write/attachments.ts` new, the shared file reader, `remote.ts`, `index.ts`, `declarations.ts`, the bridge, `coverage.json`, `README.md`).
- **Depends on:** the bridge (sc-5775, PR #529, not yet merged; change `mcp-api-tokens`) for task group 3; that change must be archived before this one, since this one modifies a requirement it adds.
- **Hosting:** no required change; defaults apply. Staging verification of a 10 MB call and of memory at the largest limit.
- **Ken's setup:** files must be copied into a plain folder such as `/Users/<you>/Receipts` (see design, "Which folder to use").
- **Reviews:** Architect, Product Owner, Security Analyst.

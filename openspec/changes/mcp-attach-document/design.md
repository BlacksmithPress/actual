# Design

## Context

See proposal.md. Facts this rests on:

- `transaction-attachment-add` (`loot-core/src/server/attachments/app.ts`) checks type by content and the server's size limit, encrypts with the budget key, uploads, then writes the row in one undo step; a split line's file goes to the parent. It is deliberately not a mutator. It returns `{ error }` rather than throwing, and does **not** check that the transaction exists.
- The hosted entry reads at most 1,000,000 bytes of a request body, after authentication and before it knows which tool is called.
- The MCP SDK's stdio read buffer defaults to 10 MiB; a 10 MiB file is about 14 MB of base64.
- Every tool call is answered within 30 seconds (`mcp-reliability`); the bridge (`mcp-api-tokens`) waits 35.
- A model chooses the tool arguments, and budget text it reads is untrusted, so a `path` is attacker-influenced input.

## Decisions

### 1. Reuse the engine handler through one API method
`addTransactionAttachment({ transactionId, name, data })` in `packages/api/methods.ts` sends `transaction-attachment-add`, like the other fork methods. No `api/` wrapper: a mutator wrapper would hold the mutation lock during the upload. The tool first checks the transaction id (`requireIds`), because the handler does not. A transaction deleted during the upload leaves a row on a deleted transaction, which nothing shows; accepted.

The handler gains one refusal: in a read-only session it uploads nothing and returns `upload-failed`, because the upload is a server write that the read-only guard on messages would not stop.

### 2. One tool, one schema everywhere
`write_attach_document { transaction_id, file_base64?, path?, name? }`, strict, exactly one of `file_base64` and `path`. `name` is required with `file_base64`; with `path` it defaults to the file's base name. Every entry lists `path`, so a client behind the bridge can send it and the bridge need not rewrite tool lists; the hosted entry refuses it. The description says where each input works. In practice a model cannot emit megabytes of base64, so an agent uses `path` (local entry or bridge); base64 is for programs and small files.

Result: `attachment_id`, `transaction_id` (the owner: the parent for a split line), `name`, `mime`, `size`, `write_id`.

### 3. A path is confined by an operator allowlist
Without confinement, an injected instruction could make the model attach any file the process can read, publishing it to the budget and everyone with access to it.

- `ACTUAL_MCP_ATTACH_DIRS`: absolute directories, separated by the platform's path delimiter. **Unset or empty (the default): every `path` is refused.** A built-in default such as `~/Downloads` is rejected: it would grant file reads nobody asked for.
- Start fails for an entry that is relative, the filesystem root, the home directory or an ancestor of it; a configured directory that resolves to one of those admits nothing.
- The path must be absolute (no `~` expansion). Both it and each directory are resolved with `realpath`; the file must lie strictly inside a directory, compared by path segments. So `..` and symlinks cannot leave.
- Open the resolved path once with `O_NOFOLLOW | O_NONBLOCK`; require a regular file by `fstat` on that descriptor; check the size before reading; read from the same descriptor, at most the limit plus one byte.
- Outside the directories, missing, unreadable, a directory or another non-file all give **one fixed refusal**, so the tool is no probe for what exists. No error names the path or repeats content.
- Content is sniffed (`detectAttachmentType`) before anything leaves the process. Keys, tokens, `.env` files and databases are none of the four types and are refused.

Remaining risk: any PDF or image inside a listed directory can be attached on a model's say-so. So the README tells the operator to list a dedicated receipts folder, not Downloads or Documents. MCP never returns document content, so the model cannot read what it attached. A local process that can swap a parent directory between `realpath` and `open` can already read the file itself.

One reader module in `packages/mcp` serves the stdio entry and the bridge. It imports only Node and the pure `detectAttachmentType`, so the bridge stays free of `@actual-app/api`.

### 4. The bridge substitutes, and nothing else
For a `tools/call` of exactly `write_attach_document` with `arguments.path` (in a batch too), the bridge reads the file with the Decision 3 rules, sets `file_base64`, sets `name` to the base name when absent, and removes `path`; the path is never sent. If the rules refuse, or both inputs are given, it answers itself (`category=refused retryable=false`) and sends nothing. The grant is checked only by the hosted entry, so a connection without `transactions:write` still has the allowed file read and sent over TLS, then refused.

### 5. Size limit
`ACTUAL_MCP_ATTACH_MAX_MB`, default 10, an integer from 1 to 25 (a configurable default); read by every entry and the bridge. MB is 1024 × 1024 bytes, as in the app. The sync server's own limit still applies, so the smaller wins. The stdio entry and the bridge size their stdin buffer to hold that file as base64 plus 1,000,000 bytes.

### 6. The hosted body cap rises for this call only
- A `/mcp` request may pass 1,000,000 bytes only if the caller's grant (read before the body) has `transactions:write`. Its cap is the base64 size of the limit plus 1,000,000 bytes.
- After parsing, a body over 1,000,000 bytes that is not a single `tools/call` of `write_attach_document` is refused; a batch is refused.
- At most `ACTUAL_MCP_ATTACH_MAX_CONCURRENT` (default 2) large bodies are held at once, from crossing 1,000,000 bytes until the response closes; the next gets 429. This bounds memory in the 512 MB container.
- A body over its cap gets HTTP 413 (today: 400 and a dropped socket). A file just over the limit fits under the cap and gets the tool's own message.

Rejected: raising the cap for every call (any token holder could push 14 MB at any tool), and a separate upload endpoint (a second authenticated surface to secure).

### 7. Time bound
The hosted 30 seconds is unchanged and starts, as now, once the body is read; it covers the upload to the sync server. A slow upload ends as "outcome unknown" with the `write_id` and finishes later (`mcp-reliability`). The bridge's wait must also cover sending the file from the Mac, so a call into which it put a file waits 120 seconds, its existing ceiling.

### 8. Refusals, audit and retries
Order: scope (wrapper), input shape, transaction id, file rules, then the attempt line, then the engine. Type, HEIC and size are thus refused with no audit line and no change. Storage full, a lower server limit, no sync server or a failed upload come back from the engine after the attempt line: the call fails with fixed text per code, the outcome line says `failed`, nothing is attached, and per "A started write is not retryable" it is `retryable=false`.

The attempt line holds the transaction id and `attachment: { name, mime, size, sha256 }`, plus `source_path` (the resolved path) when the stdio entry read one, so a misused path can be traced. Never content or base64. The outcome line lists the attachment id as created. Through the bridge the hosted log has no path.

A repeated call attaches a second copy, as in the app; a caller checks `list_transaction_attachments` first.

### 9. Not undoable, not destructive
`NOT_UNDOABLE`: "remove it in the app". Undo would need a second API method and a planner; removal over MCP is sc-4491, which can add both. Annotations: `readOnlyHint: false`, `destructiveHint: false`, so no `confirm`. No new scope: attaching changes a transaction, `transactions:write`. A reconciled transaction can be attached to, as in the app, with no override. One call is one row.

## Risks / Trade-offs

- **A wrong document is only removable in the app** until sc-4491.
- **A listed directory is readable by suggestion** (Decision 3).
- **Archive order:** `mcp-api-tokens` first.

## Open Questions

- For the Product Owner: is not-undoable acceptable until sc-4491? Is "attach twice makes two" acceptable for the backfill (sc-2666)?
- For the Security Analyst: are opt-in directories enough, or should the stdio and bridge refuse hidden files inside them too?

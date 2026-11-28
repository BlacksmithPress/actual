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

The engine gains one refusal, in the shared `uploadAttachment` so both add handlers have it: in a read-only session it uploads nothing and returns `upload-failed`, because the upload is a server write that the read-only guard on messages would not stop. MCP never meets it: a read-only connection is refused by scope before any audit line.

### 2. One tool, one schema everywhere
`write_attach_document { transaction_id, file_base64?, path?, name? }`, strict, exactly one of `file_base64` and `path`. `name` is required with `file_base64`; with `path` it defaults to the file's base name. Control characters, Unicode format characters (Cf, such as U+202E) and path separators are refused. Every entry lists `path`, so a client behind the bridge can send it and the bridge need not rewrite tool lists; the hosted entry refuses it. The description says where each input works. In practice a model cannot emit megabytes of base64, so an agent uses `path` (local entry or bridge); base64 is for programs and small files.

Result: `attachment_id`, `transaction_id` (the owner: the parent for a split line), `name` (under `text`), `mime`, `size`, `already_attached`, and `write_id` when something was written.

### 3. A path is confined by an operator allowlist
Without confinement, an injected instruction could make the model attach any file the process can read, publishing it to the budget and everyone with access to it.

- `ACTUAL_MCP_ATTACH_DIRS`: absolute directories, separated by the platform's path delimiter. **Unset or empty (the default): every `path` is refused.** A built-in default such as `~/Downloads` is rejected: it would grant file reads nobody asked for.
- Start fails with fixed text naming the setting for an entry that is relative, cannot be opened as a directory (missing, or blocked by macOS privacy protection), or is the filesystem root, the home directory or an ancestor of it. Without this a protected folder would only ever give the refusal below, and a background job would never say why.
- The setting and every path are resolved with `fs.realpath.native`: on case-insensitive APFS, `fs.realpath` keeps the case it was given. The broad-directory check compares `dev` and `ino`, walking up from the resolved home directory to the root, never strings; it runs at start and again at each call, where such a directory admits nothing.
- The path must be absolute (no `~` expansion), and its resolved form must lie strictly inside a resolved directory, compared by path segments. So `..` and symlinks cannot leave.
- Open the resolved path once with `O_NOFOLLOW | O_NONBLOCK`. On that descriptor's `fstat` require a regular file with `st_nlink` 1 (a hard link would bring an outside file in) and a size within the limit. Resolve the path again, require the same `dev` and `ino` and confinement, then read from the descriptor, at most the limit plus one byte. The read is time-bounded: by the tool bound on stdio, and 30 seconds in the bridge (a cloud placeholder file can block while it downloads).
- Outside the directories, missing, unreadable, linked, a directory or another non-file, or a read that does not finish all give **one fixed refusal**, so the tool is no probe for what exists. No error names the path or repeats content.
- Content is sniffed (`detectAttachmentType`) before anything leaves the process. The sniff reads only the first bytes: it keeps ordinary keys, tokens, `.env` files and databases out, but it is not a confidentiality control.

Threat model: the allowlist protects against a model that has only MCP tools. A model that can also write files (a shell, a file tool) can copy any content into the folder, with a document's first bytes in front, and no reader rule can stop that. Within MCP's own reach, any PDF or image in a listed directory can be attached on a model's say-so; MCP never returns document content, so the model cannot read it back. A local process able to swap directories during the read can already read the file itself.

**Which folder to use.** A new plain folder that holds only what may be attached, such as `/Users/<you>/Receipts`. Not Documents, Desktop, Downloads, iCloud Drive or a Dropbox, OneDrive, Google Drive or other cloud-synced folder: macOS can block a background process there, and cloud files may not be on disk. Paperwork that lives in such a place is **copied** into the folder (a symlink or hard link is refused). The README says exactly this.

One reader module in `packages/mcp` serves the stdio entry and the bridge. It imports only Node and the pure `detectAttachmentType`, so the bridge stays free of `@actual-app/api`.

### 4. The bridge substitutes, and nothing else
For a single (unbatched) `tools/call` of exactly `write_attach_document` with `arguments.path`, the bridge reads the file with the Decision 3 rules, sets `file_base64`, sets `name` to the base name when absent, and removes `path`; the path is never sent. If the rules refuse, or both inputs are given, it answers itself (`category=refused retryable=false`) and sends nothing. A batch holding such a path is refused the same way, whole, because the hosted entry would refuse the large batch after the file had left the Mac. The grant is checked only by the hosted entry, so a connection without `transactions:write` still has the allowed file read and sent over TLS until the hosted entry stops it (1,000,000 bytes), then is refused.

### 5. Size limit
`ACTUAL_MCP_ATTACH_MAX_MB`, default 10, an integer from 1 to 25 (a configurable default); read by every entry and the bridge. MB is 1024 × 1024 bytes, as in the app. The sync server's own limit still applies, so the smaller wins. The stdio entry sets the SDK's `maxBufferSize` to hold that file as base64 plus 1,000,000 bytes; the bridge's own line buffer has no limit to raise. The README says to set the same value on the bridge and the hosted entry, or a file between the two gets a bare 413.

### 6. The hosted body cap rises for this call only
- A `/mcp` request may pass 1,000,000 bytes only if the caller's grant (read before the body) has `transactions:write`. Its cap is the base64 size of the limit plus 1,000,000 bytes.
- After parsing, a body over 1,000,000 bytes that is not a single `tools/call` of `write_attach_document` is refused; a batch is refused.
- At most one large body per client and `ACTUAL_MCP_ATTACH_MAX_CONCURRENT` (default 2) in all are held at once, from crossing 1,000,000 bytes until the response closes; another gets 429. This bounds memory in the 512 MB container.
- A large body must be complete within `ACTUAL_MCP_ATTACH_BODY_TIMEOUT_SECONDS` (default 60, 1 to 300) of crossing 1,000,000 bytes, or it gets 408 and its slot is freed. Node's own 300 seconds would let one slow client hold the slots. A link too slow for the default raises the setting.
- A body over its cap gets HTTP 413 (today: 400 and a dropped socket). A file just over the limit fits under the cap and gets the tool's own message.
- 408, 413 and 429 must arrive: the entry stops buffering, answers with `connection: close`, discards what is still coming (bounded to a few seconds) and closes only after the response is flushed. A reset would make the bridge report "outcome unknown" for a call that never ran. The bridge reports 408 and 429 as `refused`, retryable, and 413 as `refused`, not retryable.

Rejected: raising the cap for every call (any token holder could push 14 MB at any tool), and a separate upload endpoint (a second authenticated surface to secure).

### 7. Time bound
The hosted 30 seconds is unchanged and starts, as now, once the body is read; it covers the upload to the sync server. A slow upload ends as "outcome unknown" with the `write_id` and finishes later (`mcp-reliability`). The bridge's wait must also cover sending the file from the Mac, so a call into which it put a file waits 120 seconds, its existing ceiling.

### 8. Refusals, audit and retries
Order: scope (wrapper), input shape, file rules, a sync, transaction id, the repeat check, then the attempt line, then the engine. Type, HEIC and size are thus refused with no audit line and no change. Storage full, a lower server limit, no sync server or a failed upload come back from the engine after the attempt line, and the engine can also throw (an encryption key not loaded). Either way the call fails with fixed text, the outcome line says `failed`, nothing is attached, and per "A started write is not retryable" it is `retryable=false`.

The attempt line holds the transaction id and `attachment: { name, mime, size, sha256 }`, plus `source_path` (the resolved path) when the stdio entry read one, so a misused path can be traced. Never content or base64. The outcome line lists the attachment id as created. Through the bridge the hosted log has no path.

**Repeats attach once.** A scheduled job may repeat a call, also after "outcome unknown". Inside the write lock, after a sync (so a copy attached on another device counts; a failed sync fails the call, retryable, nothing changed), the tool looks for a live attachment of the owning transaction with the same `sha256`. If one exists, it returns that id with `already_attached: true`, uploads nothing, records nothing and writes no audit line, as `write_create_payee` does for an existing payee. Content decides, not the name; removed attachments do not count. A retry while the first call is still uploading is refused by the held write lock (`mcp-reliability`), then finds the row. The check is the MCP tool's only: the app and `addTransactionAttachment` still allow two copies.

### 9. Not undoable, not destructive
`NOT_UNDOABLE`: "remove it in the app". Undo would need a second API method and a planner; removal over MCP is sc-4491, which can add both. Annotations: `readOnlyHint: false`, `destructiveHint: false`, so no `confirm`. No new scope: attaching changes a transaction, `transactions:write`. A reconciled transaction can be attached to, as in the app, with no override. One call is one row.

## Risks / Trade-offs

- **A wrong document is only removable in the app** until sc-4491.
- **A listed directory is readable by suggestion,** and a model with file tools can stage files in it (Decision 3).
- **Archive order:** `mcp-api-tokens` first.

## Open Questions

- **Unattended Kiro Crew use** needs three things outside this change: the folder setting on the bridge; a `transactions:write` grant for the token client (for example `token:kiro`), against the recommendation of reads only in `mcp-api-tokens` Decision for Ken 1, so it is a deliberate grants-file change and, on production, Ken's; and approval-free use of this one write tool in Kiro.

Settled in review: not undoable until sc-4491; hidden files need no extra rule.

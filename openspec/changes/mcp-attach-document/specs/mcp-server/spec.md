# mcp-server

## ADDED Requirements

### Requirement: The attach document tool
Every entry SHALL offer `write_attach_document` (`transactions:write`), annotated neither read-only nor destructive. It SHALL take `transaction_id`, exactly one of `file_base64` and `path`, and `name` (required with `file_base64`, else the file's base name; 1 to 200 characters, no control or Unicode format characters or path separators), and no other key. It SHALL return `attachment_id`, the owning `transaction_id`, `name`, `mime`, `size`, `already_attached`, and `write_id` when it wrote.

#### Scenario: Attach from base64
- **GIVEN** a grant with `transactions:write`
- **WHEN** a client calls the tool with a transaction id, a JPEG as `file_base64` and a name
- **THEN** it gets the `attachment_id`, and `list_transaction_attachments` lists that attachment

#### Scenario: Both inputs or neither
- **WHEN** a client sends both `file_base64` and `path`, or neither
- **THEN** the call is refused and nothing changed

#### Scenario: A deceptive name
- **WHEN** a name holds U+202E
- **THEN** the call is refused and nothing changed

#### Scenario: Without the scope on stdio
- **GIVEN** a stdio connection granted only `budget:read`
- **WHEN** it calls the tool with a `path`
- **THEN** it is refused by scope and no file is read

### Requirement: The attach tool refuses before any audit line
A transaction id that is not a live transaction, invalid base64, or content that is not an accepted type within the limit SHALL be refused before any audit line, changing nothing.

#### Scenario: An unknown transaction
- **WHEN** a client names an id that is no live transaction
- **THEN** the call is refused, nothing is uploaded and no audit line is written

### Requirement: A repeated attach changes nothing
Before its attempt line, and inside the write lock, `write_attach_document` SHALL sync and then compare the content's SHA-256 with the owning transaction's live attachments. On a match it SHALL return that attachment with `already_attached` true, upload nothing, change nothing, and write no audit line or `write_id`. A failed sync SHALL fail the call, retryable, with nothing changed.

#### Scenario: No second line
- **GIVEN** a transaction with the PDF already attached
- **WHEN** a client attaches the same bytes
- **THEN** the server receives no upload and the audit log gains no line

#### Scenario: A retry during the upload
- **GIVEN** a timed-out attach still uploading
- **WHEN** the client calls again, then once more after it settled
- **THEN** the first retry is refused as retryable and the second returns the existing `attachment_id`

#### Scenario: The server cannot be reached
- **WHEN** the sync before the comparison fails
- **THEN** the call fails with `category=unreachable retryable=true` and nothing changed

### Requirement: A path is read only inside listed directories
The stdio entry and the bridge SHALL read a `path` only when it is absolute and its resolved target is a regular file strictly inside a resolved directory of `ACTUAL_MCP_ATTACH_DIRS`. With that setting unset or empty they SHALL refuse every `path`. The file SHALL have one hard link. The size and the type SHALL be checked on the opened file before any byte is uploaded or sent.

#### Scenario: A listed directory
- **GIVEN** `ACTUAL_MCP_ATTACH_DIRS` names a receipts folder holding `a.pdf`
- **WHEN** a client calls the tool with that file's absolute path
- **THEN** it is attached under the name `a.pdf`

#### Scenario: Not configured
- **GIVEN** the setting is unset
- **WHEN** a client sends any `path`
- **THEN** the call is refused, saying paths are not enabled

#### Scenario: A secret inside the directory
- **GIVEN** a text file holding a key inside the folder
- **WHEN** a client sends its path
- **THEN** it is refused as an unsupported type, and its content appears in no output, log or upload

### Requirement: Listed attach directories are checked
A start of the stdio entry or the bridge SHALL fail with fixed text naming the setting for a listed `ACTUAL_MCP_ATTACH_DIRS` entry that is relative, cannot be opened as a directory, or is the filesystem root, the home directory or a directory containing it, judged by file identity and not by spelling; one that becomes so later SHALL admit nothing.

#### Scenario: Too broad a directory
- **WHEN** an entry starts with the setting naming the home directory, also spelled in another case on a case-insensitive disk
- **THEN** it exits with fixed text naming the setting

#### Scenario: A folder that cannot be opened
- **WHEN** an entry starts with a listed folder that is missing or that the operating system will not let it open
- **THEN** it exits with fixed text naming the setting

### Requirement: A refused path reveals nothing
A path outside the directories, missing, unreadable, hard-linked, not a regular file or not read in time SHALL get one same fixed refusal, and no refusal SHALL name the path or repeat content.

#### Scenario: Leaving the directory
- **WHEN** a client sends a path outside the folder, one using `..` to leave it, a symlink inside it that points outside, a hard link inside it to an outside file, a path in a sibling folder sharing its name prefix, or a missing file
- **THEN** each gets the same refusal and nothing is uploaded

### Requirement: The hosted entry reads no file for a caller
The hosted entry SHALL refuse a `path` with fixed text saying to send `file_base64` or use the bridge, whatever its settings, and SHALL NOT access any file named by a caller.

#### Scenario: A path to the hosted entry
- **WHEN** a client of the hosted entry sends `path`
- **THEN** the call is refused and the file is not opened

### Requirement: The attach size limit is a setting
Every entry and the bridge SHALL refuse a document over `ACTUAL_MCP_ATTACH_MAX_MB` (1 MB is 1024 × 1024 bytes; default 10, an integer from 1 to 25; another value stops the start), and the sync server's own limit SHALL still apply. The stdio entry and the bridge SHALL accept a message that holds a file of that limit as base64.

#### Scenario: Ten megabytes over stdio
- **WHEN** a client of the stdio `--writes` entry attaches a 10 MB PDF as `file_base64`
- **THEN** it is attached

#### Scenario: A lower server limit
- **GIVEN** the sync server's limit is 5 MB
- **WHEN** a client attaches a 6 MB PDF
- **THEN** the call fails naming 5 MB, and nothing is attached

### Requirement: Large requests are admitted only to attach
The hosted entry SHALL read a `/mcp` body over 1,000,000 bytes only for a caller whose grant has `transactions:write`, up to the base64 size of the attach limit plus 1,000,000 bytes, and SHALL run it only when it is a single `tools/call` of `write_attach_document`. A body over the cap that applies to its caller SHALL get 413. A refused body SHALL run no tool, and the client SHALL receive the status even while still sending.

#### Scenario: A 10 MB file
- **GIVEN** a caller with `transactions:write`
- **WHEN** it attaches a 10 MB PDF as `file_base64`
- **THEN** the call succeeds

#### Scenario: Another tool with a large body
- **WHEN** a caller sends a 2,000,000-byte call of another tool, or a batch holding an attach call
- **THEN** it is refused and no tool runs

#### Scenario: A reader's large body
- **GIVEN** a caller with only `budget:read`
- **WHEN** it sends more than 1,000,000 bytes
- **THEN** it gets 413 and no tool runs

### Requirement: Large requests are bounded
The hosted entry SHALL hold at most one body over 1,000,000 bytes per client and `ACTUAL_MCP_ATTACH_MAX_CONCURRENT` (default 2) in all, answering 429 to another. A body not complete within `ACTUAL_MCP_ATTACH_BODY_TIMEOUT_SECONDS` (default 60, 1 to 300) of passing 1,000,000 bytes SHALL get 408 and free its place.

#### Scenario: Too many at once
- **GIVEN** two clients' large bodies are being handled with the default setting
- **WHEN** a third client's passes 1,000,000 bytes, or one of the two sends a second
- **THEN** it gets 429 as a complete response, and small calls are still served

#### Scenario: A slow body
- **GIVEN** a client that passes 1,000,000 bytes and then trickles
- **WHEN** the body time limit passes
- **THEN** it gets 408 and another large body is admitted

### Requirement: An attach is audited and not undoable
The attempt line of `write_attach_document` SHALL hold the transaction id and the document's name, type, size and SHA-256, and on the stdio entry the resolved path when one was read; the outcome line SHALL name the attachment id as created. No audit line, stderr line, access record or error SHALL hold the document's content or base64. The write SHALL be declared not undoable, because removal is done in the app.

#### Scenario: The audit lines
- **WHEN** a client attaches a PDF
- **THEN** the log has an attempt and an outcome line with its `write_id`, the transaction id, the document's name, type, size and hash and the attachment id, and no content

#### Scenario: Undo
- **WHEN** a client calls `write_undo` for its attach
- **THEN** it is refused with the reason that the document is removed in the app

### Requirement: A failed attach is recorded
An engine refusal or failed upload after the attempt line SHALL fail with fixed text for its cause, record `failed` and attach nothing. An engine error thrown after the attempt line SHALL be treated the same.

#### Scenario: The upload fails
- **WHEN** the sync server refuses the upload
- **THEN** the call fails `retryable=false`, the outcome line says `failed`, and the transaction has no new attachment

### Requirement: The bridge reads an attach path
For a single `tools/call` of `write_attach_document` carrying `path`, the bridge SHALL read the file under "A path is read only inside listed directories" and the size limit, replace `path` with `file_base64`, set `name` to the base name when absent, and send no path. It SHALL give up reading a file after 30 seconds. It SHALL wait 120 seconds for the answer to a request into which it put a file.

#### Scenario: A local path against the hosted connector
- **GIVEN** a bridge with a listed receipts folder and a token with `transactions:write`
- **WHEN** the client sends the path of a PDF in it
- **THEN** the hosted entry receives its bytes and name and no path, and the client gets the `attachment_id`

#### Scenario: A token without the write scope
- **GIVEN** a bridge whose token may only read
- **WHEN** the client sends an allowed path
- **THEN** the bridge sends the file, the hosted entry refuses it and runs no tool, and the client gets a refusal

#### Scenario: A slow upload
- **GIVEN** the default bridge time bound
- **WHEN** an attach with a file takes 60 seconds to be answered
- **THEN** the client gets that answer, not a bridge timeout

### Requirement: The bridge refuses an attach path itself
When the rules refuse an attach `path`, `file_base64` is also present, or such a call is in a batch, the bridge SHALL send nothing for that request or batch and answer `category=refused retryable=false` with fixed text.

#### Scenario: A refused path
- **WHEN** the client sends a path outside the listed folders
- **THEN** the bridge answers `category=refused retryable=false` and sends no request

#### Scenario: A path in a batch
- **WHEN** the client sends a batch of an attach call with a `path` and `list_accounts`
- **THEN** both are answered `category=refused retryable=false` and nothing is sent

### Requirement: The bridge reports a refused body
The bridge SHALL answer a 408 as `category=refused retryable=true`, and a 413 as `category=refused retryable=false`, with fixed text; a 429 stays as "The bridge's errors say whether to retry" states, also when it arrives while the bridge is still sending.

#### Scenario: Refused mid-upload
- **GIVEN** the hosted entry answers 429 before the bridge has sent the whole file
- **WHEN** the bridge handles it
- **THEN** the client gets `category=refused retryable=true`, not an unknown outcome

## MODIFIED Requirements

### Requirement: The bridge relays to the hosted connector
The `actual-mcp-bridge` entry SHALL run as a child process of the MCP client over stdio and relay each JSON-RPC message to the hosted entry at `ACTUAL_MCP_URL` with the API token in `ACTUAL_MCP_TOKEN` as its bearer, and each answer back. It SHALL forward tool arguments and results unchanged, except as "The bridge reads an attach path" states. It SHALL open no listener, load no budget, create no data directory and write no budget file, and it SHALL be ready to read stdin within one second of starting.

#### Scenario: Listing and calling through the bridge
- **GIVEN** the bridge configured with a staging URL and a valid staging token
- **WHEN** the client lists tools and calls `list_accounts`
- **THEN** it gets the hosted entry's tool list and its answer

#### Scenario: Nothing stored on the Mac
- **WHEN** the bridge has served a session of reads
- **THEN** no budget file or data directory was created by it

#### Scenario: Fast start
- **WHEN** the bridge starts
- **THEN** it is reading stdin within one second, and loads no budget

### Requirement: The bridge waits longer than the hosted entry
The bridge SHALL wait `ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS` for each answer (default 35, allowed 31 to 120; any other value stops the start), longer than the hosted entry's own tool limit (at most 30 seconds), except as "The bridge reads an attach path" states for a request carrying a file, and SHALL pass the hosted entry's answer, its `category`, `retryable` and `write_id` included, to the client unchanged.

#### Scenario: The hosted entry times out a started write
- **GIVEN** the hosted entry answers a stuck write at its 30-second limit with "outcome unknown" and a `write_id`
- **WHEN** the client called the write through the bridge
- **THEN** the client receives that answer with its `write_id`, not a bridge timeout

#### Scenario: A bridge timeout out of range
- **WHEN** the bridge starts with `ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS=30`
- **THEN** it exits with a fixed error

### Requirement: Writes return their id
Every write tool SHALL return `write_id` in its result, equal to the `call_id` of its audit lines. A repeated `write_attach_document` that writes nothing ("A repeated attach changes nothing") has no audit line and no `write_id`.

#### Scenario: A write names itself
- **WHEN** a client calls `write_update_transactions` for 2 rows
- **THEN** the result carries a `write_id` that is the `call_id` of the attempt and outcome lines

# Design

## Context

Read at `development` 3b5d7f825:

- `index.ts` awaits `openBudget` before `server.connect`.
- `createServer` reads `actingUserId()` once, when the server is built.
- `get_sync_status` is registered only by the hosted entry (`remote.ts`, `registerExtra`).
- `server.ts` catches every error and returns fixed text; only a `Refusal` adds its reason.
- No call has a time bound. loot-core's `post` defaults to `timeout = null` and `postBinary` takes none, so a server that accepts and never answers is bounded only by Node's own fetch timeouts (300 s).
- `withWriteLock` bounds the waiters (30 s), not the holder.
- `assertTokenNotAdmin` runs only in `remote-index.ts` and throws one text for "unreachable" and "rejected".

## Decisions

### D1. Connect, then load after `initialized`

Config and data directory checks stay before the transport (local and fast; they still exit). Then `server.connect`. Loading (guard, sign-in, download) starts on the MCP `initialized` notification, so engine work that blocks the event loop cannot delay the `initialize` answer. The tool wrapper answers "loading" (`retryable=true`) for every tool except `get_sync_status` until the load succeeds. After a failed load the same answer carries the failure's category.

The audit identity moves from build time to call time, or every stdio audit line would say `unknown`.

A failed load closes the engine and is retried on the D2 delays. This includes a wrong password: the server stays up and tools answer `refused`, `retryable=false`. Config errors still exit.

### D2. One schedule

stdio reads `ACTUAL_MCP_SYNC_INTERVAL_SECONDS` (default 300, the hosted entry's setting). After a load or sync that failed as `unreachable` or `timeout` the next attempt comes after 5 s, doubling up to the interval; other failures wait the full interval, so a wrong password is not hammered. The hosted entry keeps its schedule. `syncNow` keeps running one sync at a time.

An attempt still running after the call time bound is recorded as failed, so the status does not look healthy while a sync hangs. If it later succeeds, the status says so. The hung request itself ends at Node's 300 s timeout.
`shortcut:` no fetch timeout of our own; add one at the engine's fetch if a 5 minute stall is seen in practice.

### D3. The time bound

`ACTUAL_MCP_TOOL_TIMEOUT_SECONDS`, both entries, default 30, 1 to 30; anything else stops the start. The wrapper races each call against it. JavaScript cannot cancel the engine call, so a call that times out keeps running. Its late result is discarded, never serialized or logged: at most one fixed line with the tool name, call id and `ok` or `failed`. A late error is scrubbed of secrets, as errors are now. stderr is a log the client or host keeps.

### D4. Timed-out writes and the lock

The wrapper gives each call a small state: `expired`, and `writing` (the `write_id`, once the attempt line is about to be appended).

- `loggedWrite` checks `expired` immediately before the attempt line. If set, it refuses: nothing was written. Every write passes through `loggedWrite`, so one check covers them all.
- At the deadline, `writing` unset: `category=timeout retryable=true`, "nothing changed". True because of the check above (it also covers a call still waiting for the lock or in a pre-read).
- At the deadline, `writing` set: `category=timeout retryable=false`, "the outcome is unknown", with the `write_id` to look up in `list_writes`. The outcome line is appended when the engine call settles.
- The lock is released only when the call settles, never by the deadline. Releasing it earlier would let a second write read a before value the first is still changing, and would let a resent batch check for duplicates before the original inserted them (sc-5748).
- A write waiting for the lock is refused no later than its own deadline, `retryable=true`.

`retryable=true` is never given to a started write by this change, whether it timed out or failed for another cause. sc-5748 adds the one exception, for a timeout only.

**Consistency with sc-4715.** A call that never settles still blocks later writes: each is refused, retryable, "nothing changed", and a restart clears it. Network hangs end by themselves (D2). Any fix in sc-4715 that frees the lock while the engine call can still apply would break the two guarantees above; ending the process is a way that does not.

### D5. Categories

Error text gains `category=<c> retryable=<true|false>` after the tool name; the rest of the fixed text stays, and no server response or budget data is added.

| Cause | Category | Retryable |
| --- | --- | --- |
| Network failure, sync server 5xx | `unreachable` | true (writes: only before the attempt line) |
| Engine reason `token-expired` or `unauthorized` | `session_expired` | false |
| The time bound | `timeout` | D4 |
| A `Refusal`, a rejected sign-in, any server rejection | `refused` | false, except "another write is still running" and a held data directory (D8) |

An error that fits none (an engine bug) carries no category and `retryable=false`, rather than a wrong one. A started write is never `retryable=true`, whatever the category.

The engine's real reason strings are confirmed against a stopped server and a revoked token in the tests, not assumed.

### D6. Reads during a background sync

Reads take no lock and do not wait for a sync. The engine applies a sync's messages in one database transaction and `api/budget-month` waits for the spreadsheet, so a read returns the copy from before or after the incoming changes. A test holds a sync open and reads.

### D7. stdio production guard

On a `production` label (after `ACTUAL_MCP_ALLOW_PRODUCTION=1`) stdio requires `ACTUAL_SESSION_TOKEN_FILE`; a password is refused at start, because it could sign in an administrator and there is no token to check. The loader runs `assertTokenNotAdmin` before every first sign-in, before anything is opened. The guard now tells "could not reach the server" apart:

- unreachable: nothing is signed in or loaded, tools answer `unreachable`, retried;
- any other failure (ADMIN, not BASIC, rejected token, bad answer): exit non-zero with the guard's fixed text.

The hosted entry keeps exiting on both. This guards the privilege of the token only; it does not make minting such a token for Kiro Crew allowed.

### D8. One stdio writes process per data directory

The write lock is per process, and every stdio `--writes` process uses `<base>-writes`. A resent create that reached a second process while the first was still inserting would pass the duplicate check and create every row twice; two engines on one SQLite file are unsafe anyway.

The `--writes` entry takes an exclusive lock after the config and directory checks and before the guard and the load: an open `BEGIN EXCLUSIVE` transaction on `<dataDir>.lock` (mode 0600, beside the audit log), with Node's built-in `node:sqlite`. The operating system drops it when the process ends, however it ends, so there is no stale lock, PID file or cleanup. The build confirms `node:sqlite` on the pinned Node.

A second instance stays up instead of exiting, so a scheduled job gets an answer it can act on: `initialize` works, `get_sync_status` shows `loaded` false, and every other tool answers `category=refused retryable=true` ("another copy of this server is using the budget"). It tries the lock every 5 s and loads once it gets it. It opens nothing and appends no audit line meanwhile.

What a concurrent Kiro Crew job sees: Kiro Crew starts one copy per chat or cron job, so only the first running copy serves. Every other one is refused, retryable, until that process ends, which for a long-lived chat can be hours. A job should retry with a delay and report failure if it runs out. The read-only entry takes no lock and is unaffected. Several writers at once need one shared server, which is the hosted connector (sc-5775 bridges to it).

## Risks

- A long legitimate write (a large undo or reconcile) now reports an unknown outcome after 30 s although it will finish. `list_writes` shows the result; chunking is sc-4743.
- A sync that lands during a create can add another device's rows to the create's read-back (sc-5795). The hosted entry has this today; the stdio schedule extends it to stdio. Undo then normally refuses, because the created count differs from the logged count. Not fixed here.
- A write that syncs first (an undo, a create with `imported_id`) queued behind a hung background sync holds the write lock until Node's 300 s fetch timeout. Writes in that window are refused, retryable, nothing changed.
- A long-lived `--writes` process keeps every other copy from writing or reading through `--writes` (D8).
- The token's permission is checked at load only, as on the hosted entry: a user made ADMIN later is served until restart.

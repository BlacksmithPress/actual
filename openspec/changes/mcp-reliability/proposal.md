# Proposal

## Why

Story sc-5739, in epic 1550. Ken (2026-11-28): reliability is the main pain point; the Actual MCP must work from Kiro Crew, a local agent gateway on his Mac, especially for scheduled jobs. Today the stdio entry signs in and downloads the budget before it connects its transport, has no sync status or re-sync, any call can hang with no bound, and a failure says only "failed. See the server log."

## What Changes

- **stdio connects first.** The budget loads in the background. Until then tools answer "loading", retryable. A failed load is retried; the process stays up.
- **stdio sync.** `get_sync_status` on both entries, now with `loaded`. stdio re-syncs on the interval and sooner after a failure.
- **Every call is bounded**, on both entries: at most 30 s, configurable downwards.
- **Errors say why**: a `category` (`unreachable`, `session_expired`, `timeout`, `refused`) and `retryable`.
- **Timed-out writes are honest.** A write that had not started writing is cancelled ("nothing changed"). One that had started reports an unknown outcome, never retryable, and keeps the write lock until it settles.
- **One writes process.** A second stdio `--writes` process on the same data directory opens nothing and answers `refused`, retryable, until the first ends.
- **stdio production guard.** On a production host stdio needs a session token whose user is exactly BASIC, as the hosted entry does.

Mobile scope: none. MCP has no UI.

Not in this change: a bridge to the hosted connector (sc-5775); running stdio against production with a minted token as the way Kiro Crew connects (rejected, violates production-identities); freeing the write lock from a call that never settles (sc-4715); duplicate detection (sc-5748, change `mcp-create-imported-id`); serving a cached copy while the server is down at start.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `mcp-server`: ADDED requirements for loading, sync status, time bound, error categories and timed-out writes; MODIFIED "Credentials from the environment" (a failed sign-in no longer exits).
- `production-identities`: ADDED the stdio production token guard.

## Impact

- **MCP code only** (`packages/mcp/src`): `index.ts`, `server.ts`, `connection.ts`, `sync.ts`, `production-guard.ts`, `write-lock.ts`, `config.ts`, `tools/write/shared.ts`, `README.md`, plus `loader.ts` and `instance-lock.ts`. One loot-core change: `server/post.ts` reports a proxy's 502, 503 or 504 with a non-JSON body as `network-failure`, as it already does for a tunnel error, so design D5 can call it `unreachable`. No API change.
- **Behavior change:** a stdio client now sees a running server where it used to see a start failure; stdio on production with a password is refused.
- **Reviews:** Architect and Product Owner (spec); Tester and Security Analyst (implementation: auth).

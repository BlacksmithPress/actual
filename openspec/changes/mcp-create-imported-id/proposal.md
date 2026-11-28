# Proposal

## Why

Story sc-5748, in epic 1550. Ken (2026-11-28): scheduled Kiro Crew jobs must be reliable. A job that times out and resends its batch can create every transaction twice.

## What Changes

- `write_create_transactions` takes an optional `imported_id` on each row.
- A row whose (account, `imported_id`) a live transaction already has, or an earlier row of the batch has, is skipped and reported. Existing rows are never changed.
- Rows without an `imported_id` behave as today.
- The audit log records what was created and what was skipped.
- A timed-out call in which every row has an `imported_id` is reported retryable.

Mobile scope: none. MCP has no UI.

Not in this change: fuzzy matching and the import tool (sc-1556); changing or reading `imported_id` through other tools.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `mcp-server`: ADDED requirements for duplicate skipping, its report and audit, and the retry exception.

## Impact

- **MCP code only:** `tools/write/transactions.ts`, `tools/write/undo.ts`, `README.md` and tests; for the retry flag, `server.ts` from sc-5739. No loot-core or API change.
- **Depends on:** change `mcp-reliability` (sc-5739) ships first: the error categories, the retry flag and the lock held past a timeout.
- **Reviews:** Architect and Product Owner (spec); Tester (implementation).

# Design

## Context

Read at `development` 3b5d7f825:

- `write_create_transactions` calls `api.addTransactions`, which runs rules on each row, passes `imported_id` through and checks nothing.
- `api.importTransactions` (`reconcileTransactions`) also runs rules, but then matches on `imported_id` and, failing that, fuzzily on amount within 7 days, and **updates** the matched row (imported id, cleared, payee, category, notes).

## Decisions

### D1. Filter in the MCP, keep `addTransactions`

`importTransactions` is rejected: it would change existing rows and would treat rows as duplicates without a matching id, which breaks "behaves as today" and "no fuzzy matching". Instead the tool reads the account's transactions that have an `imported_id`, matches them against the batch in code, drops the matching rows and repeated ones, and passes the rest to `addTransactions`. Rules, payees and cleared stay as today.

### D2. What counts as existing

A transaction in the same account, not deleted, with exactly the same `imported_id` (case-sensitive, no trimming), whatever its date or amount. The query uses `splits: 'all'`: the default hides split parents, which carry the id. A deleted transaction does not count, so a row created, undone and resent is created again. `imported_id` is 1 to 200 characters of well-formed Unicode; an unpaired surrogate is refused, because it would be stored altered and never match again.

### D3. Sync, check and write under one lock

When any row has an `imported_id`, the tool syncs first (as `write_undo` does), so rows another device or entry already pushed are seen. The sync comes before the read-back's snapshot of existing ids, or synced rows would count as created. If the sync fails the call is refused with that failure's category, nothing changed, retryable when the server was unreachable. The check and the insert happen inside the write lock, which sc-5739 holds until the engine call settles, so a resend cannot check before the original inserted. A call with no `imported_id` neither syncs nor queries, as today.

All the existing refusals still apply to every row (amount, date, ids, row limit), except the moved-history category check, which applies to the rows that will be created.

### D4. Report and audit

The result gains `duplicates`: `{ index, transaction_id }` for a row matching an existing transaction, `{ index, same_as_index }` for a repeat within the batch. `index` is the row's position in the request. The id string is not echoed: the caller has it.

The attempt line's `changes` hold only the rows to be created (so undo is unchanged; `after` now includes `imported_id`), plus a `skipped` list with the same entries and the `imported_id`. A call that skips everything makes no engine call but still appends both lines, outcome `ok`, nothing applied; `list_writes` shows it as not undoable ("nothing was created") and `write_undo` refuses it with that reason.

### D5. The retry exception

`retryable=true` for a started, timed-out create only when every row has an `imported_id`; the text says to resend the same batch. A resend to the same process while the original still runs is refused by the write lock, retryable. A resend that reaches another stdio `--writes` process is refused by the instance lock until the first has ended (`mcp-reliability` D8), so it cannot check early. Only a timeout is retryable: any other failure after the attempt line is not. With any row lacking an id, the call is not retryable.

## Limits (accepted)

- On a bank-linked account, a later bank sync may fuzzy-match a created transaction and replace its `imported_id` with the bank's. A resend after that creates it again.
- The stdio and hosted entries have separate copies and locks. The same batch sent to both at the same moment can be created twice.
- A resend creates a deleted transaction again, also on an account where the app is set not to reimport deleted ones (`sync-reimport-deleted-<account>`).
- A transaction moved to another account no longer counts for its first account, so a resend there creates it again.
- A rule cannot move a new row to another account: `addTransactions` sets the account after the rules run.
- A rule that deletes a new transaction leaves nothing to match, so a resend runs the rule again; nothing visible is duplicated.
- An `imported_id` equal to one a bank or file import used in that account is skipped as a duplicate.

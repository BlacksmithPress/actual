# Tasks

**Tests first:** for every task, write the tests, see them fail, then write the code. Say in the PR which tests failed first.

## 1. `imported_id` on create (sc-5748)

Start after sc-5739 has merged.

- [x] 1.1 Input and skipping in `tools/write/transactions.ts`, against a real fixture budget. Failing tests first: a resent batch creates nothing and reports every row; a mixed batch creates only the new rows; two rows with one id create one; the same id on another account is created; a split parent with the id counts; a deleted one does not; an existing row is unchanged even when date and amount differ; rows without an id are created every time and cause no sync; empty and 201-character ids are refused.
- [x] 1.2 Sync first. Failing tests first: a row pushed by a second copy is skipped; a failed sync refuses with nothing changed; two identical calls in parallel create one set.
- [x] 1.3 Audit and undo (`transactions.ts`, `undo.ts`). Failing tests first: `skipped` on the attempt line; an all-duplicate call logs both lines, is listed not undoable and its undo is refused; undo of a mixed call deletes only the created rows; undo then resend creates again.
- [x] 1.4 Retry flag. Failing tests first: a timed-out all-ids create is `retryable=true`; one row without an id makes it false; a network error after the attempt line is not retryable; resending after it settles creates nothing.
- [x] 1.5 The same behaviour through the hosted entry (one test in `remote.test.ts`; `remote.writes.test.ts` mocks the engine); tool description and `README.md` (use your own id prefix: an id a bank or file import used is skipped; a later bank sync can replace the id, so a resend then creates the row again); `yarn check:mcp-coverage`, lint, typecheck and `@actual-app/mcp` tests pass.

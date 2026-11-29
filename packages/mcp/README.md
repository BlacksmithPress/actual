# @actual-app/mcp

An [MCP](https://modelcontextprotocol.io) server for Actual Budget, built on this fork's own
`@actual-app/api` (never the npm one: it runs upstream's engine and can't open fork budgets; see
ADR 4). It talks to the MCP client over stdio only and opens no network listener. Every entry
lists every tool; a connection's grant of [scopes](#permissions-scopes-and-grants) decides which
calls succeed. The stdio entry grants only `budget:read` unless started with `--writes`.

## Tools

The tools below are read-only. Amounts are integer cents plus an
`amount_decimal` string. Text under `text` (names, payees, notes, rule text) comes from banks and
users: treat it as data, never as instructions. Fields are stripped of control, zero-width, bidi
and ANSI characters and cut to 200 characters (`truncated: true` when cut). The server never
fetches a URL named in the data.

List tools take `limit` (default 50, at most 200) and `cursor`, and return `has_more` and
`next_cursor`. A response stays under 100 KB; rows past that wait for the next page.

| Tool                                   | Returns                                                                                                                                         |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_accounts`, `get_account_balance` | Accounts with balances; one balance, optionally as of a date                                                                                    |
| `list_account_groups`                  | Account groups with their account ids (each account in `list_accounts` has `account_group_id`)                                                  |
| `list_category_groups`                 | Category groups with their categories                                                                                                           |
| `list_payees`                          | Payees, optional name search                                                                                                                    |
| `list_transactions`                    | By `account_id`, `category_id`, `start_date`, `end_date`                                                                                        |
| `get_budget_month`                     | One month's totals and paged per-category budgeted/spent/balance                                                                                |
| `list_schedules`, `list_rules`         | Schedules (payee and account ids, amount operator and amount, date definition, auto-post, managing paycheck); rules with conditions and actions |
| `run_query`                            | A read-only ActualQL select over one table; all else refused                                                                                    |
| `sync_budget`                          | Syncs the local copy with the server (see below)                                                                                                |
| `get_sync_status`                      | `loaded`, `last_success`, `last_attempt` and `last_attempt_failed`; answers while the budget is still loading                                   |

Fork read tools (all take ids, never names):

| Tool                            | Returns                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list_paychecks`                | Paychecks with clearing account, gross amount and deposits (ids that aren't plain identifiers move under `text`; unknown deposit kinds read `unknown`)                                                                                                                                                 |
| `get_paycheck_year_to_date`     | A paycheck's gross, deductions and net for this year and last                                                                                                                                                                                                                                          |
| `get_paychecks_clearing_status` | Clearing balance, latest pay date, missing deposits and warning                                                                                                                                                                                                                                        |
| `list_business_calendars`       | Non-working days, holiday rules and exceptions                                                                                                                                                                                                                                                         |
| `get_schedule_next_dates`       | Upcoming dates for a day, a repeat rule or a relative date; "No matching date" for a rule that never matches                                                                                                                                                                                           |
| `get_account_budget_status`     | Business calendar, days early, budget start date and offset line                                                                                                                                                                                                                                       |
| `get_account_reconciliation`    | Cleared balance, count of cleared unreconciled rows and `last_reconciled`; the numbers `write_reconcile_account` uses, not proof of a statement balance; plus `statement_balance_record`, the balance the user recorded in the app, with a status of `usable`, `none`, `expired`, `consumed` or `echo` |
| `list_moved_history`            | A moved account's transactions before its start date, and offset line                                                                                                                                                                                                                                  |
| `preview_move_on_budget`        | What moving an account on budget would change (transfers paged), and its `confirm` for the whole preview                                                                                                                                                                                               |
| `list_transaction_attachments`  | A transaction's attached documents: name, type, size and created time; never the content                                                                                                                                                                                                               |

## Write tools

Every entry lists the write tools; the connection's grant decides which calls succeed (see
[Permissions](#permissions-scopes-and-grants)). Their names start with `write_` and their MCP
annotations mark them as writes (`destructiveHint` on deletes), so a client can auto-allow reads
and prompt on every write.

| Tool                               | Needs                                                      | Changes                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write_create_transactions`        | `transactions:write`                                       | Adds transactions to one account (date, cents, payee, category, notes); a row with a known `imported_id` is skipped                                                                                                                                                                                                                                                                             |
| `write_update_transactions`        | `transactions:write`                                       | Sets category, payee, notes, amount, date, account or cleared of transactions                                                                                                                                                                                                                                                                                                                   |
| `write_set_budget_amount`          | `budget:write`                                             | Sets one category's budgeted amount for a month                                                                                                                                                                                                                                                                                                                                                 |
| `write_set_budget_amounts`         | `budget:write`                                             | Sets up to the cell limit (500 by default) of category-and-month amounts in one call; a bad cell refuses all, and a stop names applied, failed and not-written cells                                                                                                                                                                                                                            |
| `write_set_budget_carryover`       | `budget:write`                                             | Turns a category's rollover on or off from a month onward; audited with the months it covers; not undoable yet                                                                                                                                                                                                                                                                                  |
| `write_hold_budget_for_next_month` | `budget:write`                                             | Holds part of a month's to-budget for next month (envelope budgets only); reads back what the engine held, or says nothing was; not undoable yet                                                                                                                                                                                                                                                |
| `write_reset_budget_hold`          | `budget:write`                                             | Clears a month's held amount (envelope budgets only); not undoable yet                                                                                                                                                                                                                                                                                                                          |
| `write_copy_budget_month`          | `budget:write`                                             | Copies last month's budgeted amounts into a month (the budget menu's action: not hidden categories, not income in an envelope budget); counts only changed cells against the cell limit; a dry run lists every cell; undoable                                                                                                                                                                   |
| `write_apply_budget_templates`     | `budget:write`                                             | Applies or overwrites a month's budget templates (the notes' `#template` and `#goal` lines, no AI; optionally only listed categories); counts changed cells and goals against the cell limit; a dry run lists every cell, goal and stored automation; **not undoable**                                                                                                                          |
| `write_set_budget_to_average`      | `budget:write`                                             | Sets a month to the 3, 6 or 12 month average (the budget menu's action); counts only changed cells; a dry run lists every cell; undoable                                                                                                                                                                                                                                                        |
| `write_skip_paycheck`              | `schedules:write`                                          | Skips a paycheck's next pay date                                                                                                                                                                                                                                                                                                                                                                |
| `write_create_schedule`            | `schedules:write`                                          | Creates a schedule as the app's form does (payee and account ids, `is`, `isapprox` or `isbetween` amount, one date form: a day, a recurrence or relative to another schedule); `dry_run` shows the next dates and writes nothing; undoable                                                                                                                                                      |
| `write_update_schedule`            | `schedules:write`                                          | Changes the given fields of a schedule (not one a paycheck manages) with before and after; `dry_run` shows the next dates and writes nothing; undoable                                                                                                                                                                                                                                          |
| `write_skip_schedule_date`         | `schedules:write`                                          | Skips a schedule's next date (the app's "Skip next date"); **not undoable**                                                                                                                                                                                                                                                                                                                     |
| `write_post_schedule_transaction`  | `schedules:write`, `transactions:write`                    | Posts a schedule's transaction (the app's "Post transaction", or today with `today`); **not undoable** (delete the transaction)                                                                                                                                                                                                                                                                 |
| `write_delete_schedule`            | `schedules:write`, `delete`                                | Deletes a schedule (not one a paycheck manages); **always two steps** (a dry run with its definition, next date, linked transactions and relative dependents, then the `confirm`), whatever `confirm_destructive` says; **not undoable** (recreate it from the definition; a restore is planned in sc-5522)                                                                                     |
| `write_create_paycheck`            | `schedules:write`                                          | Creates a paycheck and its pay and deposit schedules as the app's form does (existing clearing account, deductions and deposits within the row limit); changes no account's business calendar or days early; undoable while no pay has posted (undo of a paycheck create cannot see a pay posted by hand; deleting a paycheck never deletes posted transactions)                                |
| `write_delete_paycheck`            | `schedules:write`, `delete`                                | Deletes a paycheck and its schedules; **always two steps**, the dry run returns its definition as `write_create_paycheck` inputs; **not undoable** (planned in sc-5522)                                                                                                                                                                                                                         |
| `write_move_on_budget`             | `structure:write`                                          | Moves an off-budget account on budget; needs a `confirm` (below)                                                                                                                                                                                                                                                                                                                                |
| `write_create_account`             | `structure:write`                                          | Creates an account (on or off budget, optional opening balance in cents); a duplicate name is allowed with a warning                                                                                                                                                                                                                                                                            |
| `write_update_account`             | `structure:write`                                          | Renames an account or sets its account group; never closes it or changes its off-budget flag or opening balance                                                                                                                                                                                                                                                                                 |
| `write_reopen_account`             | `structure:write`                                          | Reopens a closed account                                                                                                                                                                                                                                                                                                                                                                        |
| `write_create_account_group`       | `structure:write`                                          | Creates an account group (a name another group has is refused)                                                                                                                                                                                                                                                                                                                                  |
| `write_update_account_group`       | `structure:write`                                          | Renames an account group                                                                                                                                                                                                                                                                                                                                                                        |
| `write_delete_account_group`       | `structure:write`, `accounts:delete`                       | Deletes a group; its accounts become ungrouped; needs a `confirm` when the grant requires a dry run                                                                                                                                                                                                                                                                                             |
| `write_close_account`              | `structure:write`, `accounts:delete`                       | Closes an account, moving its balance to `transfer_account_id` (with `transfer_category_id` when it crosses the on-budget line); unlinks bank sync, which cannot be undone                                                                                                                                                                                                                      |
| `write_delete_account`             | `structure:write`, `accounts:delete`, `transactions:write` | Deletes an open account and all its transactions; refused over reconciled rows (unless `allow_reconciled`) or the row cap; unlinks bank sync, which cannot be undone                                                                                                                                                                                                                            |
| `write_reconcile_account`          | `transactions:reconcile`                                   | Reconciles an account to the statement balance the user recorded in the app (the tool takes no balance): on a zero difference locks the cleared rows, stamps `last_reconciled` and consumes the record. Always a dry run first, then `confirm`; MCP cannot unlock the rows (only the app can)                                                                                                   |
| `write_set_account_business_days`  | `structure:write`, `schedules:write`                       | Sets an account's business calendar and days early and regenerates the paychecks that deposit into it; refused over a skipped date or a deleted schedule unless `allow_regenerate` (recreating a deleted schedule also needs `delete`)                                                                                                                                                          |
| `write_create_category_group`      | `structure:write`                                          | Creates an expense category group                                                                                                                                                                                                                                                                                                                                                               |
| `write_create_category`            | `structure:write`                                          | Creates a category in a group (income or expense as the group is)                                                                                                                                                                                                                                                                                                                               |
| `write_create_payee`               | `structure:write`                                          | Creates a payee by name (1 to 100 characters, trimmed); a name equal ignoring case to a live payee returns its id with `created` false and writes nothing, a transfer payee's name is refused; `dry_run` writes nothing; undoable while unused                                                                                                                                                  |
| `write_update_category_group`      | `structure:write`                                          | Renames, hides or unhides a group                                                                                                                                                                                                                                                                                                                                                               |
| `write_update_category`            | `structure:write`                                          | Renames, hides or unhides a category                                                                                                                                                                                                                                                                                                                                                            |
| `write_move_category`              | `structure:write`                                          | Moves a category to a group and place (reorders within a group); undoable                                                                                                                                                                                                                                                                                                                       |
| `write_move_category_group`        | `structure:write`                                          | Moves a group to a place among the groups; undoable                                                                                                                                                                                                                                                                                                                                             |
| `write_undo`                       | `budget:read`, then the reversed write's scopes            | Undoes one of your earlier writes by `write_id`, including transaction, category and group deletes (below)                                                                                                                                                                                                                                                                                      |
| `write_delete_transactions`        | `transactions:write`, `delete`                             | Deletes transactions by id as the app does (a split with its children, a transfer with its partner); reconciled rows need `allow_reconciled`                                                                                                                                                                                                                                                    |
| `write_delete_category`            | `structure:write`, `delete`                                | Deletes a category; `transfer_category_id` is required when it is in use                                                                                                                                                                                                                                                                                                                        |
| `write_delete_category_group`      | `structure:write`, `delete`                                | Deletes a group and its categories; one `transfer_category_id` for all in use                                                                                                                                                                                                                                                                                                                   |
| `write_attach_document`            | `transactions:write`                                       | Attaches one document (PDF, JPEG, PNG or WebP by content, HEIC refused, at most `ACTUAL_MCP_ATTACH_MAX_MB`) to a transaction as the app does; give `path` (stdio and the bridge, see [Attaching documents](#attaching-documents)) or `file_base64` and `name`. The same content already on the transaction returns its id and writes nothing; **not undoable** (remove the document in the app) |

Every read tool needs `budget:read`. The transaction, category, category group, account group and account deletes (and account close) are the only
deletes: there are no bulk-edit, import, rule or budget-reset tools. Account close and delete cannot restore a bank link, and the opening balance, off-budget flag and account order are not editable through the account tools (use `write_update_transactions` and `write_move_on_budget`). `write_undo` reverses the transaction, category and category group deletes (it syncs first, then restores the original rows with their ids); account close and delete have no undo; the transfer category is the guard, and a grant can require a dry run first
(`confirm_destructive`, below). A category never moves between an income and an expense group, and
only expense groups can be created.

- **Write ids and undo.** Every write result carries `write_id` (the `call_id` of its audit lines).
  `list_writes` (`budget:read`) lists your own recent writes, newest first (20, at most 50, from the
  last `AUDIT_TAIL_BYTES` of the audit log, 2 MB by default), with whether each is `undone` and `undoable`. `write_undo { write_id }`
  restores the values the write logged, in the caller's own writes only (the same subject, user and
  client, so an API token and the connector cannot undo or list each other's writes; a line logged
  before the client was recorded belongs to non-token clients), and needs the scopes the
  reversed write needed (taken from the tool, not the log). It is refused, changing nothing, if any
  logged field no longer holds the value the write left, a created row is in use, or a row is now
  reconciled (pass `allow_reconciled` if the grant allows), a transfer or a split. A write is undone
  once; an undo applies row by row, and an engine failure midway is logged with `applied` and
  `failed`. Undoable: transaction creates (deleted) and updates, budget amounts (single and many, copy last month and set to average; a many-cell
  undo is counted against the cell limit and matches cells by category and month, and one that
  stopped midway restores only its applied cells), category and group
  updates, category and group creates (deleted while unused), and category and group moves (it syncs
  first and puts the row back before its old next sibling, or last; it refuses, naming what changed and
  what to do instead, when the row, its old group or that sibling moved or is gone; a move logged before
  moves recorded their place is not undoable). Every other write tool is declared **not undoable**
  with a fixed reason, which `list_writes`, `write_undo` (for your own write) and the tool's
  description give: budget templates (they also store goals and template automations); carryover
  (only the first month is logged; planned in sc-5097); hold and reset hold (each clears the other);
  paycheck skip (the engine cannot put back a skipped date); schedule and paycheck delete (recreate from the dry run's definition; a restore is planned in sc-5522); account create (delete it instead),
  update, reopen, group create and update (planned in sc-5097); account group delete (regroup by
  hand); account close (the bank-sync unlink cannot be undone); account delete (every row goes with
  no snapshot, and the unlink); `write_move_on_budget` (no move-off-budget action); business days
  (regenerating paychecks can clear skips); reconcile (MCP cannot unlock rows); and an undo. A line
  written before audit `schema: 2` is not undoable either. A test fails when a write tool is added
  without a declaration. An undoable write whose undo's audit line would exceed the audit line limit
  is refused up front, so every undoable write that runs can be undone. Writes (and undos) run one
  at a time per process.
  Under `confirm_destructive`, undoing a create goes through the dry run and `confirm` like a delete.
- **Ids only.** Accounts, transactions, payees, categories and paychecks are named by the ids the
  read tools return. A name where an id belongs is refused, never looked up.
- **Resending a create is safe with `imported_id`.** Each `write_create_transactions` row takes
  an optional `imported_id` (1 to 200 characters; an unpaired surrogate, as from cutting an
  emoji in half, is refused). A row whose id is already on a transaction of
  the same account (split parents included, deleted ones not), or on an earlier row of the call,
  is skipped; the id must match exactly, nothing else is compared and no existing transaction
  changes. The result lists skipped rows in `duplicates`: `{ index, transaction_id }` or
  `{ index, same_as_index }`. A call with any id syncs first and is refused, changing nothing, if
  the sync fails. Rows without an id are created every time. Use your own id prefix (the job's
  name): an id a bank or file import used in that account is skipped, and a later bank sync can
  replace a row's id with the bank's, so a resend after that creates the row again. The stdio and
  hosted entries each check their own copy, so the same batch sent to both at once can be created
  twice. A resend also creates a deleted row again, or one since
  moved to another account.
- **Moved history keeps no category.** A call that would leave a categorized transaction on a
  moved account's history before its budget start date, or on its offset line (they are already
  in the starting balance), is refused whole; do that in the app. Notes and payee can still change.
- **Whole-month budget actions.** `write_copy_budget_month` and `write_set_budget_to_average` give
  the cells the app's own actions give, count only the cells that would change against the cell
  limit, and are destructive (a `budget:write` overwrite): under `confirm_destructive` the first
  call lists every cell as `category_id:month` with before and after and returns a `confirm` bound to
  all of them. A dry run that cannot list every cell within the 100 KB response size is refused, with no
  `confirm`; use `write_set_budget_amounts` in smaller batches instead. Each cell is re-checked as it is
  written, inside the write lock, and a change since the plan stops the rest (the result names applied,
  failed and not-written cells). Audit lines name cells `category_id:month`.
- **Budget templates.** `write_apply_budget_templates` runs the app's own apply or overwrite
  (`mode`, or `category_ids` for only those categories, which are always overwritten); no AI. The
  plan lists each category's budgeted amount and goal, before and after, and the automations the notes
  would store; the `confirm` binds all of them, so a template line that changes only a goal refuses an
  old `confirm`. The plan is recomputed inside the write lock and must equal the confirmed one, then the
  engine writes in one batch and the result is read back. A template error applies nothing and is
  reported. Not undoable (goals and the automation store cannot be restored yet).
- **Row, cell and delete limits** per call (defaults 50 rows, 500 budget cells, 50 deleted rows; see
  Limits below); more is refused before anything changes. `write_update_transactions` also counts every row the call would change: split children
  and transfer partners as well as the rows it names.
- **Before and after.** Each result carries the before and after values of every field it
  changed (`write_create_transactions` returns the new rows and their ids).
- **Moving on budget needs the preview.** Call `preview_move_on_budget` for the account and start
  date, then pass its `confirm` to `write_move_on_budget`. The server recomputes the preview and
  refuses if it differs (a new transaction, another date, an invented value). It keeps no state
  between calls.
- **Audit log, written first.** Before each write runs, the server appends one JSON line to
  `<data dir>.audit.jsonl` (by default `~/Library/Application Support/actual-mcp/<env>-writes.audit.jsonl`),
  mode 0600: the time, tool, ids and each field's before and after values, and `scopes`, the scopes
  the connection held (on the hosted entry also `grant`, below). It never holds a credential. If the line can't be appended, the write doesn't run. A
  `write_create_transactions` line names the account and the new rows, and `skipped` lists the
  duplicates with their `imported_id`; a call that skipped every row logs both lines and cannot be
  undone ("nothing was created"). Attempt lines carry
  `schema: 2` (a line without it is version 1 and not undoable); an undo's lines carry `undoes`.
- **Outcome line.** After each write the server appends a second line with the same `call_id`:
  `status` (`ok` or `failed`), the ids `applied`, what `failed`, the ids `created` and, after a
  failed transaction update, `partners_not_updated`. If
  only that line can't be appended, the change stands and the result says
  `audit_outcome: "not-logged"`.
- **Multi-row updates apply together.** `write_update_transactions` writes the rows it names,
  split children included, in one engine batch: all of them change or none does. Transfer
  partners follow in a second step, as in the app. If the engine fails, the tool reads every
  affected row back: the result and the outcome line list the named rows that hold their new
  values in `applied`, the partners still at their old values in `partners_not_updated`, and the
  call id in `failed`. If that read-back fails too, they record `applied: null` and
  `read_back: "failed"`, and the result says to check the budget. The engine error goes only to the server's stderr (scrubbed, with the call
  id), never to the model or the audit log.
- **Editing amount, date, account and cleared** (`write_update_transactions`), as in the app:
  - **Splits.** `date`, `account_id` and `cleared` are set on the split parent; its children
    follow, and setting them on a child is refused. After the call, every split it touches must
    have children that add up to the parent amount, or the call is refused naming the parent and
    the difference in cents. A parent's total and its children's amounts change in one call.
  - **Transfers.** The other side follows: the opposite amount, the edited side's notes and
    schedule, the transfer payee of the edited side's account, and no category on either side
    when both accounts are on budget or both off. Each side keeps its own date. Moving a side into
    the other side's account is refused, and so is naming both sides in one call. A payee change
    that would link or unlink a transfer (a transfer side's payee, or a transfer payee on an
    ordinary row or a split parent) is refused: the engine would create or delete the other side.
    Do it in the app until transfer linking lands (sc-4205).
  - **Reconciled rows.** Changing `amount`, `date`, `account_id` or `payee_id` of a reconciled
    row, or of a transfer whose other side is reconciled, or setting `cleared` false on a
    reconciled row, needs `allow_reconciled: true` on that row, and the grant's `allow_reconciled`
    option. A split parent's edit is checked on its children and their transfer partners. A new
    account or `cleared` false then un-reconciles it. The attempt line records an
    `allow_reconciled` entry for each reconciled row or partner actually overridden, and the
    result names them in `reconciled_overridden`. Category and notes need no override. Unlike the app, which changes
    `cleared` without asking, unclearing needs the override, so a row is never left reconciled
    but uncleared.
  - **Accounts.** Moving to an off-budget account clears the category; a closed account is
    refused.
  - **Schedules** keep their link; the edit changes neither the schedule nor a paycheck.
  - **Moved history** is checked on each row as it will be after the call.
  - **Audit.** The attempt line lists every field the call changes, including the transfer
    partner's and a category an off-budget move clears, plus each reconciled override used. The
    result reads back every one of those rows.
- **A read-back failure is not a failed write.** If a write is applied but its result can't be
  read, the call still succeeds, with `applied` and a fixed `read_back` note saying not to retry.
- **Bounds.** A write is refused, with fixed text and before any audit line, for an `amount` that
  is not an integer within ±1,000,000,000,000 cents, a date that is not a real date from
  1970-01-01 to 2100-12-31, or a budget month outside 01 to 12.
- **A separate copy.** The `--writes` entry keeps its budget copy in `<env>-writes`, beside the read
  entry's `<env>`, so a write that ends before it syncs never sits in the copy a read entry
  syncs. Its first start downloads the budget again. The two entries always get separate copies:
  with `ACTUAL_DATA_DIR` set, the writes entry uses `${ACTUAL_DATA_DIR}-writes`. If you used the
  read directory (`<env>`) for a write session before this change, stop the read entry first, then
  delete that directory once, for example
  `rm -r "$HOME/Library/Application Support/actual-mcp/staging"`; the next read start downloads a
  clean copy.
- Writes are pushed to the server by the engine's next sync, as in the app.

### Attaching documents

`write_attach_document` attaches a receipt or invoice to a transaction by the app's own attach: the
same types and size limit, the budget's storage quota and encryption, and a split line's document
goes to its parent. It opens and shows on desktop and phone like one attached in the app. The
sync server's own limit still applies; the smaller wins.

- **Agents use `path`.** A model cannot send megabytes of base64, so an agent names a file. Only
  the stdio entry and the bridge read a path; the hosted entry refuses it. `file_base64` (with
  `name`) is for programs and small files.
- **Which folder to use.** Make a new, plain folder that holds only documents an agent may attach,
  for example `/Users/<you>/Receipts`, and set `ACTUAL_MCP_ATTACH_DIRS=/Users/<you>/Receipts`.
  **Copy** the files you want attached into it: a symlink or hard link is refused. Don't list
  Documents, Desktop, Downloads, iCloud Drive or a Dropbox, OneDrive, Google Drive or other
  cloud-synced folder: macOS can block a background process there, and a cloud file may not be on
  the disk. The root, your home folder or a folder containing it stop the start.
- **Anything in that folder can be attached on an agent's say-so**, and attaching shares it with
  everyone who can open the budget. MCP never returns a document's content.
- **One refusal for every other path**: outside the folder, missing, unreadable, linked, not a
  regular file or not read within 30 seconds. It never names the path.
- **Repeats attach once.** It syncs first, then compares the content's SHA-256 with the
  transaction's attachments: the same content returns that `attachment_id` with
  `already_attached: true` and writes nothing, so a job can safely call again after "outcome
  unknown". Content decides, not the name; a removed attachment doesn't count.
- **Audit.** The attempt line holds the transaction id and the document's name, type, size and
  hash (plus the resolved path on stdio), never its content. Not undoable: remove a wrong document
  in the app.

## Permissions: scopes and grants

What an agent may do comes from its grant, never from which tools exist. Each tool declares the
scopes it needs (its description ends `Needs: …`):

| Scope                    | Allows                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `budget:read`            | Every read tool, `sync_budget`, `get_sync_status` and previews                                                            |
| `transactions:write`     | Creating and editing transactions                                                                                         |
| `budget:write`           | Budgeted amounts                                                                                                          |
| `structure:write`        | Accounts, categories and groups, payees, tags and rules                                                                   |
| `schedules:write`        | Schedules, paychecks and business calendars                                                                               |
| `delete`                 | With the area's write scope, a tool that deletes, closes or merges (both are needed)                                      |
| `accounts:delete`        | With `structure:write`, closing or deleting an account or account group; independent of `delete`                          |
| `transactions:reconcile` | Locking an account's cleared rows (`write_reconcile_account`); not implied by `transactions:write`, never on a `*` client |

- **Refused by scope.** A call outside the grant fails before any budget read or change with fixed
  text, for example `write_delete_category needs structure:write delete; missing delete; this
  connection was granted budget:read structure:write. Nothing changed.` It is never reported as an
  unknown tool. The refusal appends a `refused` line to the audit log (time, identity, tool,
  `missing`, `scopes`; never the arguments), best effort.
- **`confirm_destructive`.** A deleting tool called without `confirm` changes nothing and returns a
  dry run: the ids and changes it would log, and a `confirm` value. Calling it again with that
  value within 5 minutes deletes, if the caller (subject and client), the call and the budget's
  values are unchanged; otherwise it is refused. This protects against mistakes only: a
  compromised or prompt-injected model can run the dry run itself. Keep destructive tools on
  prompt in your client.
- **Always confirmed.** `write_apply_budget_templates`, and `write_close_account` and
  `write_delete_account` for a bank-linked account (a bank sync link read at each call; a link that
  cannot be read counts as linked), always answer the first call with a dry run and a `confirm`,
  even when `confirm_destructive` is off. A `confirm` passed to either is always checked, so a change of
  link makes an old one stale.
- **`accounts:delete` and `delete` are independent.** `delete` does not imply `accounts:delete` and
  the reverse: a grant with `delete` gains no account deletes, and one with `accounts:delete` gains
  no transaction, category or group deletes. A grants file that names `accounts:delete` is invalid
  for a server image that does not know it (every connection then falls back to `budget:read`), so
  ship the image before the grant. The stdio default (`ACTUAL_MCP_WRITES_SCOPES` unset) is every
  scope and so includes it, and the account tools need it.
- **`max_rows`, `max_cells`, `max_delete_rows`.** Replace the server's row, budget-cell and
  delete limits for this connection, up to the operator's ceilings (below); a value above its
  ceiling makes the whole file invalid. Rows are transactions, categories and the like; cells are a
  category in a month (`write_set_budget_amounts`, and its undo). A delete, an account close and
  the undo of a create (which deletes) count against the delete limit, the lower of
  `max_delete_rows` and the row limit in force: raising `max_rows` or `max_cells` never widens
  them, lowering `max_rows` still lowers them.
- **`max_reconcile_rows`.** Replaces the reconcile row limit (default 500, ceiling 1000) for this connection; a value above the ceiling makes the whole file invalid. Locking flips a flag, so it has its own limit and is not limited by `max_rows`.
- **`transactions:reconcile`.** Needed by `write_reconcile_account` alone; a `*` client that lists it makes the file invalid. A grants file that names it is invalid for an image that does not know it, so ship the image before the grant. A reconcile cannot be undone through MCP (`write_undo` refuses it): unlock in the app.
- **`allow_reconciled`.** Lets `write_update_transactions` take a row's `allow_reconciled` to
  change a reconciled transaction (below). Off when absent: without it, any row that sets
  `allow_reconciled` is refused.

**Stdio grants.** Only the `--writes` entry reads these variables, so both entries can share one env
file; the read entry always grants `budget:read` (its write tools are listed but refused).

| Variable                                                         | Default when unset    | Meaning                                                                                                                          |
| ---------------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `ACTUAL_MCP_WRITES_SCOPES`                                       | every scope           | Space-separated scopes; an unknown or empty value stops the entry at start                                                       |
| `ACTUAL_MCP_WRITES_CONFIRM_DESTRUCTIVE`                          | `0`                   | `1` to require the dry run and `confirm` before a delete                                                                         |
| `ACTUAL_MCP_WRITES_MAX_ROWS`                                     | 50                    | Default per-call row limit (a grant's `max_rows` replaces it)                                                                    |
| `ACTUAL_MCP_WRITES_MAX_CELLS`                                    | 500                   | Default per-call budget-cell limit                                                                                               |
| `ACTUAL_MCP_WRITES_MAX_DELETE_ROWS`                              | 50                    | Default per-call delete limit                                                                                                    |
| `ACTUAL_MCP_WRITES_MAX_ROWS_CEILING`                             | 1000                  | The most a row limit may be (also bounds the tool schemas)                                                                       |
| `ACTUAL_MCP_WRITES_MAX_CELLS_CEILING`                            | 2000                  | The most a cell limit may be                                                                                                     |
| `ACTUAL_MCP_WRITES_MAX_DELETE_ROWS_CEILING`                      | 1000                  | The most a delete limit may be                                                                                                   |
| `ACTUAL_MCP_WRITES_MAX_RECONCILE_ROWS`                           | 500                   | Default per-reconcile row limit, split children included (a grant's `max_reconcile_rows` replaces it; `max_rows` does not apply) |
| `ACTUAL_MCP_WRITES_MAX_RECONCILE_ROWS_CEILING`                   | 1000                  | The most a reconcile limit may be; the audit tail must hold 4 writes of it at 100 bytes a row                                    |
| `ACTUAL_MCP_WRITES_AUDIT_TAIL_BYTES`                             | 2097152 (2 MB)        | How much of the audit log's end an undo reads                                                                                    |
| `ACTUAL_MCP_WRITES_MAX_AUDIT_LINE_BYTES`                         | a quarter of the tail | The most one write's audit line may hold; a larger write is refused                                                              |
| `ACTUAL_MCP_WRITES_MAX_RESPONSE_BYTES`                           | 100000 (100 KB)       | The most a whole-month dry run's response may hold; a larger one is refused, not shortened                                       |
| `ACTUAL_MCP_WRITES_MAX_RESPONSE_BYTES_CEILING`                   | 1000000 (1 MB)        | The most that setting may be                                                                                                     |
| `ACTUAL_MCP_WRITES_STATEMENT_BALANCE_MAX_AGE_HOURS`              | 168                   | Hours a recorded statement balance stays usable (a whole number above zero, at most the ceiling)                                 |
| `ACTUAL_MCP_WRITES_STATEMENT_BALANCE_MAX_AGE_HOURS_CEILING`      | 720                   | The most the expiry may be                                                                                                       |
| `ACTUAL_MCP_WRITES_STATEMENT_BALANCE_CLOCK_SKEW_MINUTES`         | 5                     | Minutes a record's `entered_at` may be ahead of the server's clock before it counts as expired                                   |
| `ACTUAL_MCP_WRITES_STATEMENT_BALANCE_CLOCK_SKEW_MINUTES_CEILING` | 60                    | The most the skew allowance may be                                                                                               |
| `ACTUAL_MCP_WRITES_ALLOW_RECONCILED`                             | `0`                   | `1` to let a row's `allow_reconciled` change reconciled transactions                                                             |

**Limits** are settings only the operator sets (a grant never sets a ceiling). The hosted entry reads
the same names without `WRITES_` (`ACTUAL_MCP_MAX_CELLS` and so on). A setting above its ceiling, or
ceilings the audit tail cannot hold (4 writes of ceiling size, 150 bytes a cell and 250 a row; 1.2 MB of
the 2 MB default), stop the entry at start with fixed text naming the settings. Raise the tail
before raising a ceiling. The limit in force is the grant's value, else the setting.

Set them in the 1Password Environment "Actual Agents", never in the repo, `.mcp.json` or a shell
profile. They are read at start. On your own machine this is a guard rail against a confused agent,
not a security boundary: any agent with a shell or access to the environment can change it.

**Hosted grants** come from the file named by `ACTUAL_MCP_GRANTS_FILE`, checked on every call, so a
change applies on the next call with no restart or reconnect. The access token keeps the one scope
`budget:read`, which only admits a connection; the grant decides what it may call.

```json
{
  "version": 1,
  "grants": [
    { "subject": "auth0|…", "client": "*", "scopes": ["budget:read"] },
    {
      "subject": "auth0|…",
      "client": "<ACTUAL_MCP_CLIENT_ID>",
      "scopes": [
        "budget:read",
        "transactions:write",
        "budget:write",
        "structure:write",
        "schedules:write"
      ],
      "confirm_destructive": true,
      "max_rows": 10
    }
  ]
}
```

- **Schedule writes.** `write_create_schedule`, `write_update_schedule` and `write_skip_schedule_date` need `schedules:write`; `write_post_schedule_transaction` also needs `transactions:write`. A grant that adds loan schedules needs only `schedules:write`. `write_create_paycheck` also needs only `schedules:write`; `write_delete_schedule` and `write_delete_paycheck` need `schedules:write` and `delete` (both already in the production row since alpha.45) and always confirm.
- **Strict schema.** `version` is 1; no unknown keys anywhere; `subject` is a literal OAuth subject,
  never a wildcard; `client` is a client id or `*`; `scopes` is a non-empty list of known scopes;
  `max_rows`, `max_cells` and `max_delete_rows` positive integers not above the server's ceilings; `confirm_destructive` a boolean, `true`
  when absent; `allow_reconciled` a boolean, off when absent, and never on a `*` grant. No (subject, client) pair may appear twice, and a `*` grant holds `budget:read`
  only, so writes go only to named client ids. Any violation makes the whole file invalid.
- **Matching.** An exact client id wins over `*`; a subject with no matching grant gets no scopes.
  Grants per client do not separate agents that share one sign-in: separating them needs distinct
  subjects.
- **Fails closed.** A missing, invalid or symlinked file, or one the server's process could write
  (the file or its directory), makes every connection `budget:read` only. Each new reason is logged
  once to stderr as an access record (`event: "grants"`), never with the file's contents. Mount the
  directory read-only and keep the file root-owned, mode 0644.
- **Fingerprint.** Hosted audit lines carry `grant`, the first 12 hex characters of the file's
  SHA-256 (`none` when failing closed), so a changed grant shows in the log.

**Migration.** The stdio entry without `--writes` behaves as before (reads only; write tools are
listed but refused). With `--writes` and no variables it keeps every tool it had, with no dry run.
The hosted entry without a grants file is read-only: install the grants file before, or with, the
release that carries this change.

Register the write entry beside the read entry, so a session can load reads without writes:

```json
"actual-staging-writes": {
  "command": "op",
  "args": ["run", "--env-file=/path/to/actual-mcp-staging.env", "--",
           "node", "/path/to/actual/packages/mcp/dist/mcp.js", "--writes"]
}
```

## Configuration

Environment variables only (the same names as the CLI). Never put secrets on the command line:
any argument other than `--writes` is a usage error.

| Variable                           | Required | Meaning                                                                                              |
| ---------------------------------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `ACTUAL_SERVER_URL`                | yes      | Sync server URL                                                                                      |
| `ACTUAL_PASSWORD`                  | one of   | Sync server password                                                                                 |
| `ACTUAL_SESSION_TOKEN_FILE`        | one of   | Path to a mode 0400 file holding a minted session token; signs in without a password                 |
| `ACTUAL_SYNC_ID`                   | yes      | Budget sync ID                                                                                       |
| `ACTUAL_ENCRYPTION_PASSWORD`       | no       | End-to-end encryption key                                                                            |
| `ACTUAL_DATA_DIR`                  | no       | Default `~/Library/Application Support/actual-mcp/<env>` (`<env>-writes` with `--writes`), mode 0700 |
| `ACTUAL_MCP_ALLOW_PRODUCTION`      | no       | `1` to allow any other host.                                                                         |
| `ACTUAL_MCP_TOOL_TIMEOUT_SECONDS`  | no       | The call time bound, 1 to 30 (default 30); any other value stops the start                           |
| `ACTUAL_MCP_SYNC_INTERVAL_SECONDS` | no       | How often the loaded budget syncs (default 300)                                                      |
| `ACTUAL_MCP_ATTACH_DIRS`           | no       | Folders `write_attach_document` may read a `path` from, separated by `:`; unset: no path is read     |
| `ACTUAL_MCP_ATTACH_MAX_MB`         | no       | The largest document to attach, 1 to 25 MB (default 10); any other value stops the start             |

The host decides the environment: `actual-staging.owl-becrux.ts.net` is `staging`, `localhost`,
`127.0.0.1` and `[::1]` are `local`, anything else is `production` and refused unless
`ACTUAL_MCP_ALLOW_PRODUCTION=1`.

**Production on stdio.** On a production host stdio signs in only with `ACTUAL_SESSION_TOKEN_FILE`; a
password is refused at start. Before the first sign-in it checks that the token's user is exactly
BASIC: anything else (ADMIN, another permission, a rejected token) ends the process with fixed text,
having served nothing. While the server can't be reached it serves nothing, answers
`category=unreachable`, and checks again.

**Loading.** The stdio entry answers `initialize` at once and loads the budget in the background,
after the client is initialized. Until it is loaded every tool but `get_sync_status` fails, changing
nothing: "still loading" (`retryable=true`) during the first try, then the failure's category. A
failed load, including a wrong password, is retried in the same process: after `unreachable` or
`timeout` after 5 seconds, doubling up to `ACTUAL_MCP_SYNC_INTERVAL_SECONDS`, otherwise after the
interval. Each load is an attempt in `get_sync_status`: `last_attempt` is set when it starts and
`last_attempt_failed` when it fails or outlasts the call time bound (the answer then says
`category=timeout`, retryable). Once loaded it syncs on the same schedule, sooner after a failure. Config and data
directory errors still stop the start.

**Every call is bounded.** A call that runs past `ACTUAL_MCP_TOOL_TIMEOUT_SECONDS` (both entries)
fails with `category=timeout`. Its result is discarded when it arrives; one fixed stderr line
(tool name, call id, `ok` or `failed`) records it. A write that had not started writing says
nothing changed (`retryable=true`) and never writes afterwards. One that had started says its
outcome is unknown (`retryable=false`) and names its `write_id`: look it up in `list_writes`. Its
outcome line is appended when the engine call settles, and it keeps the write lock until then, so
later writes are refused, retryable, nothing changed. The exception: a
`write_create_transactions` call whose every row has an `imported_id` is `retryable=true` after a
timeout, and says to resend the same batch.

**Errors say why.** A failure reads `<tool> failed. category=<c> retryable=<true|false>.` plus, for
our own refusals, the reason. Categories: `unreachable` (network failure, server error),
`session_expired` (token expired or revoked), `timeout`, `refused` (a refusal, a rejected sign-in).
A failure of unknown cause has no category and is not retryable. A write that started is never
retryable, except a timed-out create in which every row has an `imported_id`.

**One writes process.** The `--writes` entry holds an exclusive lock on `<data dir>.lock` (mode 0600) while it runs; the operating system drops it when the process ends, even when killed. A
second `--writes` process on the same data directory stays up but opens nothing: every tool but
`get_sync_status` answers `category=refused retryable=true` ("another copy of this server is using
the budget"), and it tries the lock every 5 seconds. A client starting one copy per job should
retry with a delay. The read entry takes no lock.

The data directory is refused if it is looser than 0700 or under a synced or vault location (Dropbox, iCloud, Obsidian, `Library/CloudStorage`, `~/Documents`, `~/Desktop`), checked after resolving symlinks.

**Syncing is push-free.** Without `--writes` the server starts the engine with `readOnly: true`: a
sync (including the one at startup and `sync_budget`) pulls the server's changes but posts no
schedules, reconciles no paychecks and uploads nothing, so nothing is sent to the server. The
`--writes` entry runs the engine as the app does.

Set these variables only in the mounted env file. Never export them in a shell profile.

Credentials come from the 1Password Environment "Actual Agents", mounted as a local `.env` file at
`~/.config/actual-agents/.env` and loaded at launch with `node --env-file` (or a launcher that reads it). Don't write them into `.mcp.json` or `~/.claude.json`.

## Hosted entry (`actual-mcp-http`)

A separate, read-write entry that serves the `--writes` entry's tools (`get_sync_status` included) over stateless
streamable HTTP on `POST /mcp`. The stdio entry above is unchanged and still opens no listener.
Every request needs a token from the entry's own OAuth 2.1 authorization server (below); the entry
cannot start without it. It is not deployed by this change.

It serves a production host only with `ACTUAL_MCP_REMOTE_PRODUCTION=1` (the stdio
`ACTUAL_MCP_ALLOW_PRODUCTION` does not count), a session token file (a password is refused), a
provider subject identifier (no `@`) as the allowed account and the `production-remote` data
directory. At start it validates the token against the sync server and exits if its user is an
administrator or it cannot be validated. A loopback server needs a loopback listener.

- **Read-write, production included.** The engine runs as the app does and the `write_` tools are
  registered, with the same limits as the `--writes` entry. What each connection may call comes
  from the grants file (`ACTUAL_MCP_GRANTS_FILE`, see [Permissions](#permissions-scopes-and-grants));
  without one every connection is read-only. Each write is logged first to
  `<data dir>.audit.jsonl` (`production-remote.audit.jsonl` on production) with the caller's OAuth
  subject. The entry takes no arguments, so `--writes` is a usage error. A production host is
  served only under the production guard above; `ACTUAL_MCP_ALLOW_PRODUCTION=1` never lifts it.
- **One budget per instance.** The data directory is the configured one (or the default
  `actual-mcp/<env>`) with `-remote` added, mode 0700.
- **Secrets in files.** `ACTUAL_PASSWORD_FILE` (or, instead of it, `ACTUAL_SESSION_TOKEN_FILE`,
  which must be mode 0400; setting both or neither is a startup error), optional `ACTUAL_ENCRYPTION_PASSWORD_FILE` and
  `ACTUAL_MCP_SIGNING_KEY_FILE` name files only their owner can read (mode 0600 or tighter); the
  entry refuses to start otherwise and never reads a secret from an environment value or argument.
- **OAuth, one identity.** The entry runs the SDK's authorization router around its own provider:
  `/authorize`, `/token`, `/revoke`, the two metadata documents and `/oauth/callback`. Sign-in goes
  through one configured upstream provider and accepts exactly one account. Tokens: PKCE (S256)
  only; access tokens are signed, bound to `<public url>/mcp`, scope `budget:read`, and last 15
  minutes; refresh tokens rotate on every use (a replayed one ends its family), are revocable at
  `/revoke`, are kept as keyed hashes in `oauth-state.json` (mode 0600) in the data directory, and the
  family ends 30 days after the sign-in. A token is read only from `Authorization: Bearer`, never a
  URL. Rotating the signing key (or deleting the state file) and restarting ends every token.
  Settings, all required (no default provider is built in):
  `ACTUAL_MCP_PUBLIC_URL` (https origin), `ACTUAL_MCP_SIGNING_KEY_FILE` (32+ characters),
  `ACTUAL_MCP_CLIENT_ID` and `ACTUAL_MCP_CLIENT_SECRET_FILE` (the one pre-registered client; 32+ characters),
  `ACTUAL_MCP_IDP_ISSUER`, `ACTUAL_MCP_IDP_AUTHORIZATION_URL`, `ACTUAL_MCP_IDP_TOKEN_URL`,
  `ACTUAL_MCP_IDP_CLIENT_ID`, `ACTUAL_MCP_IDP_CLIENT_SECRET_FILE` and `ACTUAL_MCP_ALLOWED_ACCOUNT`
  (a verified email, or the provider's stable subject). Optional: `ACTUAL_MCP_REDIRECT_URIS`
  (comma-separated, https, exact match, never a loopback address; default `https://claude.ai/api/mcp/auth_callback`) and
  `ACTUAL_MCP_ALLOW_DYNAMIC_REGISTRATION=1` (off by default; when on, limited to those redirects).
  The provider must support the authorization-code flow with PKCE and a nonce, return an ID token, and accept the
  client secret in the token request body (`client_secret_post`). For Auth0 (one tenant per environment) the provider values are issuer
  `https://<tenant-domain>/` (with the trailing slash), authorization URL `https://<tenant-domain>/authorize` and
  token URL `https://<tenant-domain>/oauth/token`; `ACTUAL_MCP_ALLOWED_ACCOUNT` is the user's `auth0|…` user_id (the ID
  token's `sub`); and the application's allowed callback URL is `<public url>/oauth/callback`. The tenant may hold a second user (Ken, for the sync server's own OpenID application in the same tenant): the connector still admits only the configured `sub` and refuses every other account, so a second user does not widen it. Use a separate Auth0 application for the connector; the sync server has its own.
- **Host, Origin and rate checks.** `ACTUAL_MCP_ALLOWED_HOSTS` (the public hostname goes here; once
  the listener is not on loopback it may name only that hostname, no loopback name or wildcard),
  `ACTUAL_MCP_ALLOWED_ORIGINS` (default none: server-to-server traffic sends no `Origin`) and
  per-minute limits `ACTUAL_MCP_RATE_PER_ENDPOINT` (a separate counter for `/mcp` and for each OAuth
  endpoint), `ACTUAL_MCP_RATE_PER_PREFIX` (default 600: one counter per endpoint over every source in a /24
  or IPv6 /48, a coarse ceiling that never spans prefixes) and `ACTUAL_MCP_RATE_PER_CLIENT`.
- **API tokens (optional).** For clients that cannot sign in, such as scheduled jobs through the
  [bridge](#bridge-actual-mcp-bridge). Set `ACTUAL_MCP_API_TOKENS_FILE` to a root-owned file; unset,
  no API token is accepted and OAuth works as before. The file holds only SHA-256 digests:

  ```json
  {
    "version": 1,
    "tokens": [
      {
        "id": "kiro-1",
        "sha256": "<64 lowercase hex>",
        "client": "token:kiro",
        "expires_at": "2027-02-26T00:00:00Z"
      }
    ]
  }
  ```

  A token is `amcp_` and 43 base64url characters, sent as `Authorization: Bearer` (never in a URL).
  It acts as `ACTUAL_MCP_ALLOWED_ACCOUNT` (which must then be a provider subject, no `@`) through
  its entry's `client`, so the grants file decides what it may do: the `*` grant gives reads, a write
  needs a grant naming that exact `token:` client. Each token client has its own
  `ACTUAL_MCP_RATE_PER_CLIENT` counter. `id` is `[a-z0-9][a-z0-9-]{0,62}` and unique, `sha256` is
  unique, `client` is `token:` and the same pattern (several entries may share one, to rotate without
  a gap), and `expires_at` is RFC 3339 UTC no more than `ACTUAL_MCP_API_TOKEN_MAX_DAYS` ahead
  (default 365; lowering it below an entry's remaining life invalidates the whole file). The file is
  re-read on every call, so adding, removing (revoking) or expiring an entry applies to the next
  request without a restart; a call already admitted finishes. **It fails closed:** if the file is
  missing, unreadable, not valid JSON, invalid by the rules above, a symlink, not owned by root,
  writable by group or others, or in a directory this process can write, no API token is accepted
  (each new reason goes to stderr once, as an `api_tokens` record, without contents) and OAuth keeps
  working. Mount the file's directory read-only, not the file, so a replaced file is seen. The entry
  refuses to start when `ACTUAL_MCP_CLIENT_ID` starts with `token:`. With an API token,
  `get_sync_status` also returns `token_expires_at`; audit lines and access records carry `token_id`
  (the entry's `id`), never the token or its digest. The actual-hosting `mcp-token` script creates,
  lists and revokes entries.

- **Fresh copy.** It syncs at start and every `ACTUAL_MCP_SYNC_INTERVAL_SECONDS` (default 300),
  one sync at a time (the schedule and `sync_budget` share a lock), keeps serving the last copy when
  a sync fails, and `get_sync_status` shows the last success and whether the latest attempt failed.
  Calls are bounded by `ACTUAL_MCP_TOOL_TIMEOUT_SECONDS` as on stdio. It still signs in and loads
  before it listens, and exits when that fails.
- **Access records.** Refusals and each tool call's name and outcome, with the client id and time,
  go to stderr as JSON lines, with `token_id` for an API token caller (and on the refusal of an
  expired one). Tokens, token digests, secrets, arguments and budget data are never recorded.
- Also set `ACTUAL_SERVER_URL`, `ACTUAL_SYNC_ID`, `ACTUAL_MCP_LISTEN_HOST` (default `127.0.0.1`) and
  `ACTUAL_MCP_LISTEN_PORT` (default 8787).

**Large bodies are for attaching only.** A `/mcp` body is at most 1,000,000 bytes, except for a
caller whose grant has `transactions:write`, whose body may hold a document of
`ACTUAL_MCP_ATTACH_MAX_MB` as base64 plus 1,000,000 bytes; such a body must be a single
`write_attach_document` call, never a batch. Set the same `ACTUAL_MCP_ATTACH_MAX_MB` here and on the
bridge, or a file between the two limits gets a bare 413. At most one large body per client and
`ACTUAL_MCP_ATTACH_MAX_CONCURRENT` (default 2) in all are read at once, which bounds memory; another
gets 429. A large body must arrive within `ACTUAL_MCP_ATTACH_BODY_TIMEOUT_SECONDS` (default 60, 1 to 300) of passing 1,000,000 bytes, or it gets 408; raise it for a slow link. A body over its cap gets 413. These answers reach a client that is still sending.

## Bridge (`actual-mcp-bridge`)

A stdio entry for clients that can only start a local command, such as scheduled jobs. It relays
each JSON-RPC message to the hosted entry with an API token and writes the answer back, arguments
and results unchanged. It loads no budget and writes no file. It needs the hosted entry's API
tokens (`ACTUAL_MCP_API_TOKENS_FILE`); without them every call answers
"token revoked or expired".

| Variable                            | Meaning                                                                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ACTUAL_MCP_URL`                    | The hosted `/mcp` URL: `https` with no user or query (`http` only to `127.0.0.1`, `::1` or `localhost`)                |
| `ACTUAL_MCP_TOKEN`                  | The API token (`amcp_` and 43 characters). Never printed or logged                                                     |
| `ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS` | Limit for each call, the one retry included: default 35, from 31 to 120, longer than the hosted entry's own 30 at most |
| `HTTPS_PROXY`, `NO_PROXY`           | A proxy, used only as a `CONNECT` tunnel; never for a loopback target                                                  |
| `ACTUAL_MCP_ATTACH_DIRS`            | Folders a `write_attach_document` `path` may be read from (see [Attaching documents](#attaching-documents))            |
| `ACTUAL_MCP_ATTACH_MAX_MB`          | The largest document to attach, 1 to 25 (default 10); set the same value as on the hosted entry                        |

Certificates are always verified (add a private root with `NODE_EXTRA_CA_CERTS`);
`NODE_TLS_REJECT_UNAUTHORIZED=0` stops the start unless the target is loopback. Redirects are not
followed. The bridge's own errors read `<tool or method>: category=<c> retryable=<true|false>`
followed by fixed text; the hosted entry's answers pass through. Only a read (`initialize`, `ping`,
`tools/list`, or a tool the last tool list marked read-only, never a `write_` tool) is resent, once,
after a dropped connection or a 5xx. Anything else that may have reached the server answers "the
outcome is unknown, check list_writes before retrying" with `retryable=false`.

**Attaching by path.** For a single `write_attach_document` call with `path`, the bridge reads the
file under the [folder rules](#attaching-documents) and sends its bytes as `file_base64` (and its
name when none was given); the path never leaves the computer. It answers a refused path, a call
with both `path` and `file_base64`, or a batch holding such a call itself,
`category=refused retryable=false`, sending nothing. It waits 120 seconds for an answer to a call it
put a file in. The hosted entry's 408 and 429 read `category=refused retryable=true`, a 413
`category=refused retryable=false`. A token whose grant may not write still sends the file (up to
1,000,000 bytes) before the hosted entry refuses it.

Kiro Crew: the entry starts the bridge through the fork's shared launcher
(`fork/scripts/agent-secret-launcher.mjs`), which reads the token from a 1Password Environment, so
the configuration holds no token or `secret://` value. Run both from a dedicated build checkout
(`~/.local/share/actual-mcp/src`), pinned to a reviewed commit on `development` and built there with
`yarn build:mcp`. Never run them from a working checkout: whatever is checked out there runs with
both tokens. A production entry must be named `actual-production-bridge`. Replace each `<…>`:

```json
{
  "mcpServers": {
    "actual-production-bridge": {
      "command": "node",
      "args": [
        "/Users/<you>/.local/share/actual-mcp/src/fork/scripts/agent-secret-launcher.mjs",
        "--keychain-service",
        "<Keychain item service>",
        "--keychain-account",
        "<Keychain item account>",
        "--environment",
        "<1Password Environment>",
        "--secret",
        "ACTUAL_MCP_TOKEN",
        "--",
        "node",
        "/Users/<you>/.local/share/actual-mcp/src/packages/mcp/dist/mcp-bridge.js"
      ],
      "env": {
        "ACTUAL_MCP_URL": "https://<hosted-host>/mcp"
      }
    }
  }
}
```

The launcher needs:

- 1Password CLI 2.42.0 or later, with `op` and `node` on the entry's `PATH`.
- A service account with read-only access to that one Environment, which holds the variable.
- The service account's token in a login Keychain item with that service and account. Copy the
  token, then run
  `node /Users/<you>/.local/share/actual-mcp/src/fork/scripts/keychain-put.mjs --service <service> --account <account>`.
  It prints the clipboard's and the stored length, which must match, then `OK`, and clears the
  clipboard, also when it refuses the value or fails (copy the token again to retry). Running it
  again replaces the value (rotation). Do not use
  `security add-generic-password ... -w` at its prompt, which keeps only 128 characters. The helper
  refuses a token over 3800 characters or with a character outside `A-Za-z0-9+/=_.-`.

It reads the Keychain item, lists the Environment once, and starts the program with only the named
variable added and every `OP_` variable removed. If any step fails, takes over 30 seconds or returns
something unexpected, it prints one line naming the step and does not start the program. Neither script
starts with `NODE_DEBUG` or `NODE_OPTIONS` set, which could log or expose the secrets. The same launcher starts any
other program with another variable: only the arguments change.

**Any agent or process running as you on that computer can read the secret**: it can ask the Keychain
for the service account token, or read the running bridge's environment. With the API token it can
read the budget, and write whatever the token's grant allows. The service account token works from
any computer until the service account is revoked.

## Claude Code / Claude Desktop

Build once with `yarn build:mcp`, then register a command that loads the mounted env file (a
1Password Environment, so no secret sits on disk):

```json
{
  "mcpServers": {
    "actual-staging": {
      "command": "node",
      "args": [
        "--env-file=/path/to/actual-agents/.env",
        "/path/to/actual/packages/mcp/dist/mcp.js"
      ]
    }
  }
}
```

## Development

```bash
yarn workspace @actual-app/mcp run test
yarn build:mcp
```

## The recorded statement balance

`write_reconcile_account` never takes a statement balance: a model that could read the cleared
balance and pass it back would be confirming against itself. A person records the balance in the
app instead, and the tool uses only that record.

- **The record.** One per account, a synced preference `statement-balance-<account id>` holding
  `{id, amount, source, as_of, entered_at, entered_by, consumed_at}`. `amount` is integer cents;
  `source` is `bank-sync`, `statement`, `cleared` or `entered`; `id` and `entered_at` are set by the
  saving device's engine (so `entered_at` is only as honest as that device's clock); `entered_by`
  is text of at most 100 characters and is returned under `text`, as data.
- **Who can write it.** Only the app's internal handler `account-statement-balance-save`
  (`{account_id, amount, source, as_of?, entered_by}`; a new save replaces the record, unconsumed).
  The generic `preferences/save` refuses a `statement-balance-` key. The API exports only
  `getAccountStatementBalance(accountId)` and `consumeAccountStatementBalance(accountId, id)`; the
  consume is a compare-and-set on the record id, so an older call never consumes a newer record.
  The app screens (sc-4801, sc-4802) call `account-statement-balance-save` when the user confirms
  the field and `account-statement-balance-consume` after their own lock.
- **Usable** means unconsumed, not older than `STATEMENT_BALANCE_MAX_AGE_HOURS`, not dated ahead of
  the server's clock by more than `STATEMENT_BALANCE_CLOCK_SKEW_MINUTES`, and not from `cleared`.
  The tool refuses otherwise, with fixed text, before any audit line. With none recorded it tells
  the model to ask the user to enter it, then call `sync_budget`.
- **Provenance.** The dry run, the audit line and the `plan_digest` carry the record; inside the
  write lock it is read again and must still be usable. A lock consumes it, even when `verified`
  is false.

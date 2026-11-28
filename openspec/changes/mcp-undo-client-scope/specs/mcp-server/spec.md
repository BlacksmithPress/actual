## MODIFIED Requirements

### Requirement: Write audit log
The server SHALL append one JSON line per write to its audit log with the time, the acting identity (`user_id` and `subject`, and on the hosted entry `token_id` when the caller used an API token), `client` (the connection's client id, `local` on the stdio entry), the effective scopes, on the hosted entry a fingerprint of the grants file, the tool, `schema: 2`, the ids and the fields changed with their before and after values, and on an undo `undoes`. It SHALL never log a secret, token or token digest. A line without `schema` is version 1 and not undoable. Recording `client` leaves `schema` at 2.

#### Scenario: An audit line names its identity
- **WHEN** a write tool records an attempt and its outcome
- **THEN** both lines carry `user_id`, the sync-server user id (`unknown` if the server gave none), `subject`, the OAuth subject (`local` on the stdio entry), `client`, the connection's client id (`local` on the stdio entry), and `scopes`, the scopes the connection held

#### Scenario: An audit line names its API token
- **WHEN** a token client's write records an attempt and its outcome
- **THEN** both lines carry the entry's `token_id`, and neither carries the token or its digest

#### Scenario: A write is logged
- **WHEN** a client updates one transaction's notes
- **THEN** the log gains one line naming the tool, the transaction id and the notes before and after, and the file mode is 0600

#### Scenario: An undo is logged
- **WHEN** a client undoes a write
- **THEN** the log gains an attempt and an outcome line with `undoes` set to the original `write_id`

### Requirement: List my writes
`list_writes` (`budget:read`) SHALL return the caller's own recent writes (as "Undo a write" defines them), newest first, 20 by default and at most 50, each with `write_id`, time, tool, row count, status, `undone` and `undoable` (with its fixed reason when false, from "Every write declares whether it is undoable" or the line's state). It SHALL read at most the last 2 MB of the audit log and never list another identity's or another client's write, or a budget value.

#### Scenario: Find a write after context loss
- **GIVEN** the caller made 3 writes and another identity made 1
- **WHEN** the client calls `list_writes`
- **THEN** it lists the caller's 3, newest first, and not the other identity's

#### Scenario: Old lines are not undoable
- **GIVEN** an audit line written before `schema: 2`
- **WHEN** the client calls `list_writes`
- **THEN** that write shows `undoable` false with a reason

#### Scenario: A declared tool
- **GIVEN** the caller's own `write_reconcile_account` write
- **WHEN** the client calls `list_writes`
- **THEN** it shows `undoable` false with the reason that MCP cannot unlock reconciled rows

#### Scenario: A token client lists only its own writes
- **GIVEN** the OAuth connector and a token client act as the same subject and each made a write
- **WHEN** either calls `list_writes`
- **THEN** it lists its own write and not the other's

### Requirement: Undo a write
`write_undo { write_id }` SHALL reverse the caller's own earlier write by replaying its audit line, not the engine's undo stack. It SHALL first check, with one refusal text, that the write exists and is the caller's (`subject`, `user_id` and `client` all match; `unknown` never matches alone). A line without `client` SHALL belong to a client outside the `token:` namespace, and a line without `client` that has a `token_id` to no client. For the caller's own write it SHALL then give the fixed reason when the line or tool is not undoable, and only then check the reversed tool's scopes from a code table keyed by tool, never from the line.

#### Scenario: Undo a batch of category changes
- **GIVEN** a `write_update_transactions` call that changed the category of 23 transactions
- **WHEN** the client calls `write_undo` with its `write_id`
- **THEN** all 23 have their earlier category and the log has an undo line with `undoes`

#### Scenario: A grant that cannot write transactions
- **GIVEN** a connection granted `budget:read` and `budget:write`
- **WHEN** it calls `write_undo` for its own `write_update_transactions` write
- **THEN** the call is refused by scope naming `transactions:write` and nothing changed

#### Scenario: Another identity's write
- **GIVEN** a read-only connection, and a write by another subject whose `user_id` is also `unknown`
- **WHEN** it calls `write_undo` with that `write_id`, or an unknown one
- **THEN** both are refused with the same text, with no scope or reason named, and nothing changed

#### Scenario: Not undoable
- **WHEN** a client calls `write_undo` for its own write with `applied` null, `read_back` failed, no outcome line, or that is itself a `write_undo`
- **THEN** the call is refused as not undoable with a fixed reason and nothing changed

#### Scenario: Another client's write under the same subject
- **GIVEN** the OAuth connector and a token client act as the same subject
- **WHEN** either calls `write_undo` for the other's write
- **THEN** it gets the same refusal as for an unknown `write_id` and nothing changed

#### Scenario: A line from before the client was recorded
- **GIVEN** the caller's subject and user on an audit line with no `client` and no `token_id`
- **WHEN** a client calls `list_writes`
- **THEN** a non-token client sees that write and a token client does not

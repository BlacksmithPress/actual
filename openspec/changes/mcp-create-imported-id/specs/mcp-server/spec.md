# mcp-server

## ADDED Requirements

### Requirement: A create skips known imported ids
`write_create_transactions` SHALL accept an optional `imported_id` of 1 to 200 characters on each row, and SHALL NOT create a row whose `imported_id` is on a live transaction of the same account (split parents included) or on an earlier row of the call. Matching SHALL be exact, on account and `imported_id` only. An existing transaction SHALL NOT be changed. Rows without an `imported_id` SHALL be created as before.

#### Scenario: A resent batch
- **GIVEN** a batch with `imported_id`s was created
- **WHEN** the client sends it again
- **THEN** nothing is created and every row is reported as a duplicate

#### Scenario: A mixed batch
- **WHEN** a batch holds new rows and rows already created
- **THEN** only the new rows are created and the skipped ones are listed

#### Scenario: Twice in one batch
- **WHEN** two rows of one call share an `imported_id`
- **THEN** one transaction is created

#### Scenario: Another account
- **WHEN** an `imported_id` used in one account is sent for another
- **THEN** the row is created

### Requirement: The duplicate check sees synced rows
A call with any `imported_id` SHALL sync before checking and SHALL be refused, changing nothing, if the sync fails. The check and the create SHALL happen under one write lock.

#### Scenario: The sync fails
- **GIVEN** the sync server is unreachable
- **WHEN** a client sends a batch with an `imported_id`
- **THEN** the call is refused with `category=unreachable retryable=true` and nothing is created

#### Scenario: A row from another copy
- **GIVEN** a transaction with the `imported_id` was pushed to the server by another client
- **WHEN** the client sends a row with that id
- **THEN** it is reported as a duplicate

### Requirement: Skipped rows are reported and audited
The result SHALL list each skipped row by its position, with the existing transaction's id or the position of the earlier row it repeats. The audit log SHALL record the rows created and the rows skipped, also when every row was skipped. A call that created nothing SHALL be listed as not undoable. This SHALL hold on every entry.

#### Scenario: The audit log shows both
- **WHEN** a hosted or stdio create makes 1 transaction and skips 1
- **THEN** its audit lines name the created id and the skipped row with its `imported_id`

#### Scenario: Nothing to undo
- **GIVEN** a call in which every row was skipped
- **WHEN** the client calls `write_undo` for it
- **THEN** it is refused because nothing was created, and no transaction changes

### Requirement: A create with imported ids may be resent
A `write_create_transactions` call in which every row has an `imported_id` SHALL be treated as idempotent: when it times out after starting to write it SHALL be reported `retryable=true`. If any row lacks one, it SHALL NOT.

#### Scenario: Resend after a timeout
- **GIVEN** such a call timed out while writing and later completed
- **WHEN** the client resends the same batch
- **THEN** nothing more is created and every row is reported as a duplicate

# mcp-server

## ADDED Requirements

### Requirement: The stdio server answers before the budget is loaded
The stdio entry SHALL connect its transport before it contacts the sync server or loads the budget, SHALL answer `initialize` within 2 seconds whatever the server or budget is doing, and SHALL load the budget in the background. Until the budget is loaded every tool except `get_sync_status` SHALL fail saying it is loading, with `retryable=true`, and change nothing. A failed load SHALL be retried without a restart, and the "loading" answer SHALL then carry the failure's category.

#### Scenario: A server that never answers
- **GIVEN** the sync server accepts connections and never answers
- **WHEN** a client sends `initialize` and then calls `list_accounts`
- **THEN** `initialize` is answered within 2 seconds and the call says the budget is loading, retryable

#### Scenario: The server comes back
- **GIVEN** the sync server was down when the entry started
- **WHEN** the server is reachable again and the client later calls `list_accounts`
- **THEN** the accounts are returned by the same process

### Requirement: Every entry reports its sync status
Every entry SHALL offer `get_sync_status` (`budget:read`) with `loaded`, `last_success`, `last_attempt` and `last_attempt_failed`, also while the budget is not loaded. The stdio entry SHALL sync on `ACTUAL_MCP_SYNC_INTERVAL_SECONDS` (default 300). When a load or sync fails because the server is unreachable or does not answer, the stdio entry SHALL try again sooner than the interval. An attempt that outlasts the call time bound SHALL be reported as failed until it succeeds.

#### Scenario: A failure and then a success
- **GIVEN** a loaded stdio server whose sync server stops
- **WHEN** a sync fails, the sync server returns, and the client calls `get_sync_status` after the retry
- **THEN** it first showed `last_attempt_failed` true with the earlier `last_success`, and now shows a later success, without a restart

#### Scenario: A read during a sync
- **WHEN** a client calls a read tool while a background sync is running
- **THEN** the call answers from the local copy without waiting for the sync

### Requirement: Every tool call is time-bounded
Every tool call on every entry SHALL return within the call time bound: `ACTUAL_MCP_TOOL_TIMEOUT_SECONDS`, default 30, at least 1 and at most 30. Another value SHALL stop the start with fixed text. A call that reaches the bound SHALL fail with `category=timeout`.

#### Scenario: A call during an outage
- **GIVEN** the sync server accepts connections and never answers
- **WHEN** a client calls `sync_budget`
- **THEN** it returns within 30 seconds with `category=timeout retryable=true`

#### Scenario: A bound above the ceiling
- **WHEN** the entry starts with the setting at 60
- **THEN** it exits with a fixed error naming the setting

### Requirement: Failures say their category and whether to retry
A failed tool call SHALL state `retryable=true` or `retryable=false` and, when the cause is one of them, `category=unreachable`, `session_expired`, `timeout` or `refused`. A failure of unknown cause SHALL carry no category and `retryable=false`. The text SHALL stay fixed text with no secret, URL, server response or budget data.

#### Scenario: The server is unreachable
- **GIVEN** the sync server is stopped
- **WHEN** a client calls `sync_budget`
- **THEN** the call fails within 30 seconds with `category=unreachable retryable=true`

#### Scenario: An expired session
- **GIVEN** the session token was revoked
- **WHEN** a client calls `sync_budget`
- **THEN** the call fails with `category=session_expired retryable=false`

#### Scenario: A scope refusal
- **WHEN** a read-only connection calls a write tool
- **THEN** the failure carries `category=refused retryable=false` and the existing reason

### Requirement: A timed-out write is reported truthfully
A write that has not appended its attempt line when the time bound is reached SHALL NOT write afterwards, and SHALL report that nothing changed, retryable. A write that has appended it SHALL report that its outcome is unknown, with its `write_id`, and SHALL NOT be reported retryable unless another requirement declares that call idempotent. Its outcome line SHALL be appended when the engine call settles.

#### Scenario: A write stuck before writing
- **GIVEN** a write still waiting on a read when the bound is reached
- **WHEN** that read later completes
- **THEN** the client was told nothing changed, and no attempt line or change follows

#### Scenario: A write stuck while writing
- **GIVEN** the engine does not return from `write_update_transactions` within the bound
- **WHEN** the call returns
- **THEN** it says the outcome is unknown, `retryable=false`, and names the `write_id`

### Requirement: A timed-out write keeps the write lock
The write lock SHALL be held until the engine call settles, not only until the caller is answered. A later write that cannot take it within its own bound SHALL be refused, retryable, with nothing changed.

#### Scenario: A write behind a slow one
- **GIVEN** a timed-out write whose engine call is still running
- **WHEN** a second write is called
- **THEN** it is refused as retryable and writes nothing, and a write called after the first settles succeeds

## MODIFIED Requirements

### Requirement: Credentials from the environment
The server SHALL read the sync server URL, sync id and budget encryption key from `ACTUAL_SERVER_URL`, `ACTUAL_SYNC_ID` and `ACTUAL_ENCRYPTION_PASSWORD`, and sign in with exactly one of `ACTUAL_PASSWORD` or a session token in the 0400 file named by `ACTUAL_SESSION_TOKEN_FILE` (never an environment value). It SHALL accept no secret on its command line, never print, log or return a secret, and use fixed error text with no credential, URL userinfo or response body.

#### Scenario: A secret on argv
- **WHEN** the server is started with `--password hunter2`
- **THEN** it exits with a fixed usage error that does not repeat `hunter2`

#### Scenario: Sign-in with a session token
- **GIVEN** `ACTUAL_SESSION_TOKEN_FILE` names a 0400 file holding a valid token and no password is set
- **WHEN** the server starts
- **THEN** it signs in with that token, and the audit-identity user lookup (`subscribe-get-user`) returns the token's user id

#### Scenario: A loose token file
- **GIVEN** the token file has mode 0600
- **WHEN** the server starts
- **THEN** it exits with a fixed error that names neither the path nor the token

#### Scenario: A password and a token together
- **GIVEN** both `ACTUAL_PASSWORD` and `ACTUAL_SESSION_TOKEN_FILE` are set
- **WHEN** the server starts
- **THEN** it exits with a fixed error saying to set exactly one

#### Scenario: A failed sign-in
- **GIVEN** `ACTUAL_PASSWORD` is wrong
- **WHEN** the stdio server starts and a client calls a read tool
- **THEN** the call fails with `category=refused`, stderr says "Could not sign in to the Actual server", and neither stderr nor any tool result contains the password or the encryption key

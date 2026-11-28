# Spec Delta

## ADDED Requirements

### Requirement: API tokens come from a token file
When `ACTUAL_MCP_API_TOKENS_FILE` is set, the hosted entry SHALL also admit a bearer that starts with `amcp_` and whose SHA-256 digest equals the `sha256` of an unexpired entry in that file. When it is unset, no API token SHALL be accepted, and OAuth works as before.

#### Scenario: A valid token reads
- **GIVEN** a token file with an unexpired entry for client `token:kiro` and a grants file whose `*` grant holds `budget:read`
- **WHEN** a client calls `list_accounts` with that entry's token as the bearer
- **THEN** the call succeeds

#### Scenario: An unknown token
- **WHEN** a client calls with an `amcp_` bearer that matches no entry
- **THEN** the call is refused with 401 and the request counts against the source and prefix limits

### Requirement: The token file is re-read and holds only digests
The token file SHALL be read on every call through one open descriptor, so adding, revoking or expiring a token applies on the next call without a restart. It SHALL hold only digests, and the server SHALL never store or log a plaintext token.

#### Scenario: A revoked token
- **GIVEN** a token that worked on the previous call
- **WHEN** its entry is removed from the file and the client calls again
- **THEN** the call is refused with 401, without a restart

#### Scenario: An expired token
- **GIVEN** an entry whose `expires_at` has passed
- **WHEN** a client calls with its token
- **THEN** the call is refused with 401, the refusal record carries that entry's `token_id`, and other entries still work

### Requirement: The token file schema is strict
A token file SHALL be valid only when `version` is 1, it has no unknown keys, and every entry has exactly `id` (matching `^[a-z0-9][a-z0-9-]{0,62}$`, unique), `sha256` (64 lowercase hex, unique), `client` (matching `^token:[a-z0-9][a-z0-9-]{0,62}$`) and `expires_at` (an RFC 3339 UTC time no more than `ACTUAL_MCP_API_TOKEN_MAX_DAYS` ahead, default 365). Several entries MAY share a `client`.

#### Scenario: A duplicate id
- **WHEN** two entries have the same `id`
- **THEN** the file is invalid and no API token is accepted

#### Scenario: An expiry too far ahead
- **GIVEN** the default ceiling
- **WHEN** an entry's `expires_at` is 400 days ahead
- **THEN** the file is invalid and no API token is accepted

#### Scenario: A client outside the namespace
- **WHEN** an entry's `client` is `claude-connector`
- **THEN** the file is invalid and no API token is accepted

### Requirement: API tokens fail closed
The hosted entry SHALL accept no API token when the token file is missing, unreadable, not valid JSON, invalid by schema, a symlink, not owned by root, writable by group or others, or in a directory the server's process can write. It SHALL record each new reason once to stderr, without file contents, and OAuth SHALL keep working.

#### Scenario: A missing file
- **GIVEN** `ACTUAL_MCP_API_TOKENS_FILE` names a file that does not exist
- **WHEN** a client calls with any `amcp_` bearer
- **THEN** it is refused with 401, stderr records the reason once, and an OAuth client is still served

#### Scenario: Wrong ownership or mode
- **GIVEN** the token file is owned by the server's uid, or is mode 0666
- **WHEN** a client calls with a token that the file lists
- **THEN** it is refused with 401

#### Scenario: A writable directory
- **GIVEN** a root-owned 0644 token file in a directory the server's uid can write
- **WHEN** a client calls with a token that the file lists
- **THEN** it is refused with 401

### Requirement: An API token acts as the allowed account through its own client
A matching token SHALL act as the configured allowed account (`ACTUAL_MCP_ALLOWED_ACCOUNT`) with the entry's `client` as its client id, and the grants file SHALL decide its scopes as for any client. It creates no new identity. Only a grant naming that exact client id SHALL give it a write.

#### Scenario: A write without a grant
- **GIVEN** a grants file with only the `*` grant (`budget:read`)
- **WHEN** a token client calls `write_update_transactions`
- **THEN** the call is refused by scope and nothing changes

#### Scenario: A write with an exact grant
- **GIVEN** a grant for the allowed account and client `token:kiro` with `transactions:write`
- **WHEN** that client calls `write_update_transactions` with a valid token
- **THEN** the call succeeds, and the audit lines carry the allowed account as `subject`, `token:kiro` as the client and the entry's `token_id`

### Requirement: A token's subject is a provider subject
With `ACTUAL_MCP_API_TOKENS_FILE` set, the hosted entry SHALL exit at start with a fixed error when `ACTUAL_MCP_ALLOWED_ACCOUNT` contains `@`, on staging as on production, because grants and audit lines are keyed by the provider's subject identifier.

#### Scenario: An email as the allowed account
- **GIVEN** `ACTUAL_MCP_API_TOKENS_FILE` is set and `ACTUAL_MCP_ALLOWED_ACCOUNT=ken@example.com` on a staging instance
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error before it listens

### Requirement: Token client ids are their own namespace
Token client ids SHALL start with `token:`, and no OAuth client id SHALL: the hosted entry SHALL exit with a fixed error at start when `ACTUAL_MCP_CLIENT_ID` starts with `token:`, and dynamic registration SHALL never issue such an id.

#### Scenario: A colliding pre-registered client id
- **WHEN** the hosted entry starts with `ACTUAL_MCP_CLIENT_ID=token:kiro`
- **THEN** it exits with a fixed error before it listens

### Requirement: Each token client has its own rate limit
Each token client SHALL count against its own per-client limit (`ACTUAL_MCP_RATE_PER_CLIENT`), and a valid token on `/mcp` SHALL skip the source and prefix counters as a valid OAuth token does.

#### Scenario: One client over its limit
- **GIVEN** two token clients, one of which exceeds its per-client limit
- **WHEN** both call `/mcp`
- **THEN** the first is refused with 429 and the second, and the OAuth connector, are served

### Requirement: An API token sees its own expiry
`get_sync_status`, called with an API token, SHALL also return `token_expires_at`, the matched entry's `expires_at`. It SHALL be absent for an OAuth caller and SHALL never carry the token or its digest.

#### Scenario: A token caller
- **GIVEN** a token whose entry expires at `2027-02-26T00:00:00Z`
- **WHEN** its client calls `get_sync_status`
- **THEN** the result includes `token_expires_at` `2027-02-26T00:00:00Z`

#### Scenario: An OAuth caller
- **WHEN** the OAuth connector calls `get_sync_status`
- **THEN** the result has no `token_expires_at`

## MODIFIED Requirements

### Requirement: Authenticated with OAuth
Every request to the MCP endpoint SHALL carry either a valid access token from this server's OAuth 2.1 authorization-code flow with PKCE, bound to this server's resource URL and holding the scope `budget:read`, or a valid API token from the token file ("API tokens come from a token file"). A request without one SHALL get a 401 that names the protected-resource metadata, and a token of either kind SHALL never be accepted in a URL.

#### Scenario: No token
- **WHEN** a client calls the endpoint without a token
- **THEN** it receives 401 with a `WWW-Authenticate` header pointing to the metadata, and no tool runs

#### Scenario: A token for another resource
- **GIVEN** a token issued for a different resource URL
- **WHEN** a client calls the endpoint with it
- **THEN** the call is refused with 401

#### Scenario: A token in the query string
- **WHEN** a client sends a valid OAuth or API token as a URL query parameter
- **THEN** the call is refused with 401

### Requirement: Short-lived, revocable tokens
OAuth access tokens SHALL be short-lived (no more than one hour), and refresh tokens SHALL expire (no more than 30 days after issue) and be revocable. Revoking a refresh token SHALL stop it, and rotating the signing key SHALL invalidate every OAuth token at once. API tokens are not signed: each SHALL expire at its entry's `expires_at`, within the token file's ceiling, and SHALL be revoked by removing its entry.

#### Scenario: A revoked refresh token
- **GIVEN** a client holding a refresh token that has been revoked
- **WHEN** it asks for a new access token
- **THEN** the request is refused

#### Scenario: An expired refresh token
- **GIVEN** a refresh token issued 31 days ago
- **WHEN** a client asks for a new access token with it
- **THEN** the request is refused

#### Scenario: Rotating the signing key
- **GIVEN** a valid access token
- **WHEN** the signing key is rotated and the server restarted
- **THEN** that token is refused

#### Scenario: Rotating the signing key leaves API tokens
- **GIVEN** a valid API token
- **WHEN** the signing key is rotated and the server restarted
- **THEN** the API token still works until its entry is removed or expires

### Requirement: Access is recorded without data
The hosted entry SHALL record sign-ins, token issues, refreshes, revocations and refusals, and the name and status of each tool call, with the client id, the `token_id` when the caller used an API token, and the time, and SHALL NOT record tokens, token digests, secrets, tool arguments or budget data.

#### Scenario: A tool call is recorded
- **WHEN** a client calls `list_payees` with a search term
- **THEN** the record holds the tool name, status, client id and time, and not the search term or any payee

#### Scenario: A token call is recorded
- **WHEN** a token client calls `list_payees`
- **THEN** the record holds its client id and `token_id`, and neither the token nor its digest

### Requirement: The allowed production account is not the administrator's
The administrator's account, which holds the budget's ADMIN role, SHALL NOT be the allowed account. No agent SHALL hold a sign-in credential of the allowed account (its identity-provider login, its sync-server session token, or an OAuth refresh token). An API token, which acts as that account only through its own client and grant, SHALL be held only by the client it was created for, as `production-identities` states.

#### Scenario: The administrator signs in
- **GIVEN** a production instance whose allowed account is the assistant's subject
- **WHEN** the administrator's account signs in at the production application
- **THEN** no code or token is issued

# Spec Delta

## ADDED Requirements

### Requirement: The bridge relays to the hosted connector
The `actual-mcp-bridge` entry SHALL run as a child process of the MCP client over stdio and relay each JSON-RPC message to the hosted entry at `ACTUAL_MCP_URL` with the API token in `ACTUAL_MCP_TOKEN` as its bearer, and each answer back. It SHALL forward tool arguments and results unchanged. It SHALL open no listener, load no budget, create no data directory and write no budget file, and it SHALL be ready to read stdin within one second of starting.

#### Scenario: Listing and calling through the bridge
- **GIVEN** the bridge configured with a staging URL and a valid staging token
- **WHEN** the client lists tools and calls `list_accounts`
- **THEN** it gets the hosted entry's tool list and its answer

#### Scenario: Nothing stored on the Mac
- **WHEN** the bridge has served a session of reads
- **THEN** no budget file or data directory was created by it

#### Scenario: Fast start
- **WHEN** the bridge starts
- **THEN** it is reading stdin within one second, and loads no budget

### Requirement: The bridge's target and token
The bridge SHALL accept only an `https` `ACTUAL_MCP_URL` with no userinfo and no query, except `http` to a loopback host (`127.0.0.1`, `::1`, `localhost`), and only an `ACTUAL_MCP_TOKEN` matching `^amcp_[A-Za-z0-9_-]{43}$`. Otherwise it SHALL exit at start with a fixed error that does not repeat the token.

#### Scenario: A plain http URL
- **WHEN** the bridge starts with `ACTUAL_MCP_URL=http://mcp.example.com/mcp`
- **THEN** it exits with a fixed error and sends nothing

#### Scenario: Loopback for tests
- **WHEN** the bridge starts with `ACTUAL_MCP_URL=http://127.0.0.1:3000/mcp`
- **THEN** it starts

#### Scenario: A missing token
- **WHEN** the bridge starts without `ACTUAL_MCP_TOKEN`
- **THEN** it exits with a fixed error

### Requirement: The bridge sends its token only over verified TLS
For a non-loopback target the bridge SHALL exit at start with a fixed error when `NODE_TLS_REJECT_UNAUTHORIZED` is `0`, SHALL send the token only over TLS verified against the target's host name, and SHALL use a proxy only as an HTTPS `CONNECT` tunnel. A loopback target SHALL use no proxy.

#### Scenario: Certificate checks turned off
- **GIVEN** `NODE_TLS_REJECT_UNAUTHORIZED=0` and an `https` target that is not loopback
- **WHEN** the bridge starts
- **THEN** it exits with a fixed error and sends nothing

#### Scenario: A certificate for another host
- **GIVEN** the target presents a self-signed certificate, or one for another host name
- **WHEN** the client calls a tool
- **THEN** the call fails with `category=unreachable retryable=true` and the token was not sent

#### Scenario: A proxy
- **GIVEN** an HTTPS proxy is configured
- **WHEN** the bridge calls a non-loopback target
- **THEN** it opens a `CONNECT` tunnel and verifies the target's certificate through it, and a loopback target bypasses the proxy

### Requirement: The bridge never shows its token
The bridge SHALL write only JSON-RPC messages to stdout, and SHALL NOT print, log or return the token, put it in a URL, or include it or a response body in any error.

#### Scenario: stdout stays JSON-RPC
- **WHEN** the bridge serves a session that includes a refused call and a timeout
- **THEN** every stdout line parses as a JSON-RPC message, and neither stdout nor stderr contains the token

### Requirement: The bridge follows no redirect
The bridge SHALL NOT follow an HTTP redirect, same-origin included, and SHALL answer the request with `category=refused retryable=false` instead, so the token is never sent to another URL.

#### Scenario: A redirect
- **GIVEN** the target answers 307 to another host
- **WHEN** the client calls a tool
- **THEN** the call fails with `category=refused retryable=false` and no request reaches the other host

### Requirement: The bridge waits longer than the hosted entry
The bridge SHALL wait `ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS` for each answer (default 35, allowed 31 to 120; any other value stops the start), longer than the hosted entry's own tool limit (at most 30 seconds), and SHALL pass the hosted entry's answer, its `category`, `retryable` and `write_id` included, to the client unchanged.

#### Scenario: The hosted entry times out a started write
- **GIVEN** the hosted entry answers a stuck write at its 30-second limit with "outcome unknown" and a `write_id`
- **WHEN** the client called the write through the bridge
- **THEN** the client receives that answer with its `write_id`, not a bridge timeout

#### Scenario: A bridge timeout out of range
- **WHEN** the bridge starts with `ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS=30`
- **THEN** it exits with a fixed error

### Requirement: The bridge's errors say whether to retry
Every error the bridge makes itself SHALL read `<method or tool>: category=<c> retryable=<true|false>` followed by fixed text and no response body. A request never sent SHALL be `category=unreachable retryable=true`. A 401 SHALL be `category=session_expired retryable=false` with "token revoked or expired". A 429 SHALL be `category=refused retryable=true` with "rate limited; retry later", since the hosted entry refuses it before any tool runs.

#### Scenario: The host is unreachable
- **GIVEN** the target's name does not resolve, or the connection is refused
- **WHEN** the client calls any tool
- **THEN** it gets `category=unreachable retryable=true`

#### Scenario: Rate limited
- **WHEN** the hosted entry answers 429
- **THEN** the client gets `category=refused retryable=true` with "rate limited; retry later"

#### Scenario: A revoked token
- **WHEN** the hosted entry answers 401
- **THEN** the client gets `category=session_expired retryable=false` with "token revoked or expired"

### Requirement: A possibly started write is never retryable
When a request that is not a read may have reached the hosted entry (a drop after sending, a 5xx, or the bridge's own timeout), the bridge SHALL answer `retryable=false`, saying the outcome is unknown and to check `list_writes`, and SHALL not resend it. A read in the same case SHALL be `retryable=true`.

#### Scenario: A read with no answer
- **GIVEN** the network stalls and the hosted entry's answer never arrives
- **WHEN** the client calls `list_accounts`
- **THEN** by the bridge limit it gets `category=timeout retryable=true`

#### Scenario: A write with no answer
- **GIVEN** the network stalls and the hosted entry's answer never arrives
- **WHEN** the client calls `write_update_transactions`
- **THEN** by the bridge limit it gets `category=timeout retryable=false` saying the outcome is unknown and to check `list_writes`, and the write is not resent

#### Scenario: A 502 on a write
- **GIVEN** the proxy in front of the hosted entry answers 502 to `write_create_transactions`
- **WHEN** the bridge handles it
- **THEN** the client gets `category=unreachable retryable=false` saying the outcome is unknown and to check `list_writes`, and the write is not resent

### Requirement: The bridge retries only reads
When the connection drops after sending, or a 5xx comes back, the bridge SHALL resend the request once if it is a read (`initialize`, `ping`, `tools/list`, or a `tools/call` of a tool that is not `write_`-prefixed and was annotated `readOnlyHint: true` in the last tool list it relayed), SHALL resend a batch only when every element is a read, and SHALL never resend anything else.

#### Scenario: A dropped read
- **GIVEN** the connection drops before a response to `list_accounts`
- **WHEN** the bridge handles it
- **THEN** it resends once, and the client gets the second attempt's answer or an error

#### Scenario: A dropped write
- **GIVEN** the connection drops before a response to `write_set_budget_amount`
- **WHEN** the bridge handles it
- **THEN** it does not resend, and the client gets `retryable=false` saying the outcome is unknown

#### Scenario: A call before any tool list
- **GIVEN** the bridge has relayed no `tools/list` yet
- **WHEN** the connection drops during a `tools/call`
- **THEN** it does not resend

#### Scenario: A mixed batch
- **GIVEN** a batch of `list_accounts` and `write_set_budget_amount`
- **WHEN** the connection drops before a response
- **THEN** it does not resend the batch

## MODIFIED Requirements

### Requirement: Write audit log
The server SHALL append one JSON line per write to its audit log with the time, the acting identity (`user_id` and `subject`, and on the hosted entry `token_id` when the caller used an API token), the effective scopes, on the hosted entry a fingerprint of the grants file, the tool, `schema: 2`, the ids and the fields changed with their before and after values, and on an undo `undoes`. It SHALL never log a secret, token or token digest. A line without `schema` is version 1 and not undoable.

#### Scenario: An audit line names its identity
- **WHEN** a write tool records an attempt and its outcome
- **THEN** both lines carry `user_id`, the sync-server user id (`unknown` if the server gave none), `subject`, the OAuth subject (`local` on the stdio entry), and `scopes`, the scopes the connection held

#### Scenario: An audit line names its API token
- **WHEN** a token client's write records an attempt and its outcome
- **THEN** both lines carry the entry's `token_id`, and neither carries the token or its digest

#### Scenario: A write is logged
- **WHEN** a client updates one transaction's notes
- **THEN** the log gains one line naming the tool, the transaction id and the notes before and after, and the file mode is 0600

#### Scenario: An undo is logged
- **WHEN** a client undoes a write
- **THEN** the log gains an attempt and an outcome line with `undoes` set to the original `write_id`

### Requirement: The token scope admits, the grant permits
The hosted entry's OAuth access tokens SHALL keep the single scope `budget:read`, and an API token admits like one. Either only admits a connection to the endpoint. What the connection may call SHALL come only from its grant, so a grant change needs no new sign-in or new token.

#### Scenario: An existing connection gains writes
- **GIVEN** a token issued before this change, with scope `budget:read`
- **WHEN** the subject's grant adds `transactions:write` and the client calls `write_update_transactions`
- **THEN** the call succeeds without reconnecting

#### Scenario: A token client gains writes
- **GIVEN** a valid API token for client `token:kiro` and only the `*` grant
- **WHEN** a grant for `token:kiro` with `transactions:write` is added and the client calls `write_update_transactions`
- **THEN** the call succeeds with the same token

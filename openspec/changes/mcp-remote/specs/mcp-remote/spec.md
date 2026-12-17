# Spec Delta

## ADDED Requirements

### Requirement: A separate read-write hosted entry
The hosted server SHALL be its own entry, apart from the stdio entry, that serves the same tools as the stdio `--writes` entry over stateless streamable HTTP; the connection's grant decides which calls succeed (`mcp-server`). It SHALL listen only on its configured address (loopback by default), and the stdio entry SHALL stay unchanged and listener-free.

#### Scenario: The stdio entry still opens no listener
- **WHEN** the `actual-mcp` stdio entry is running
- **THEN** it has no listening socket, as before

#### Scenario: The hosted entry serves the writes entry tools
- **WHEN** an authorized client lists the hosted entry's tools
- **THEN** it lists the read tools and the `write_` tools of the stdio `--writes` entry and `get_sync_status`, and no others

#### Scenario: A hosted write is audited with its OAuth subject
- **WHEN** an authorized client calls a write tool
- **THEN** the hosted entry's audit log gains an attempt and an outcome line carrying the caller's OAuth subject

#### Scenario: A hosted sync runs the engine as the app does
- **WHEN** the hosted entry opens its budget
- **THEN** it opens it without `readOnly`, so writes sync and push like the app's

### Requirement: Production under an identity guard
The hosted entry SHALL serve a `production` host only with `ACTUAL_MCP_REMOTE_PRODUCTION=1` (the stdio `ACTUAL_MCP_ALLOW_PRODUCTION` does not count), a session token file whose user is exactly BASIC (never ADMIN), a provider subject identifier (no `@`) as the account and the `production-remote` data directory; otherwise it SHALL exit with a fixed error before it listens. Production is read-write like staging.

#### Scenario: Production without the flag
- **GIVEN** `ACTUAL_SERVER_URL` names a host labelled `production` and only `ACTUAL_MCP_ALLOW_PRODUCTION=1` is set
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error before it signs in or listens

#### Scenario: Production with a password
- **GIVEN** the production flag is set and `ACTUAL_PASSWORD_FILE` is set instead of a session token
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error that does not name the secret

#### Scenario: Production with an email as the account
- **GIVEN** the production flag and a session token are set and the allowed account is an email address
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error

#### Scenario: Production with an administrator's token
- **GIVEN** every other guard condition is met and the session token belongs to an ADMIN user
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error that does not name the token, before it listens

#### Scenario: Production with the guard met
- **GIVEN** the flag, a 0400 session token file, a subject identifier as the account and every other required setting
- **WHEN** the hosted entry starts
- **THEN** it serves the production budget through the read and write tools, with its audit log at `production-remote.audit.jsonl`

### Requirement: Production identity
A production instance SHALL sign users in only through its own application (client id, secret and callbacks) in the shared Auth0 tenant (Ken's decision of 2026-11-04: one tenant for staging and production), SHALL accept exactly one account, the assistant's provider subject identifier (for Auth0, its `auth0|...` `sub`), and SHALL NOT be configured with the staging client or account.

#### Scenario: A staging client on production
- **GIVEN** the production flag and a client id or account that equals the staging instance's
- **WHEN** the deployment review compares the two configurations
- **THEN** the review fails and the instance is not deployed

#### Scenario: A staging user on production
- **GIVEN** a staging test user in the shared tenant, who can reach the production application at the provider, so the allowed `sub` is what keeps them out
- **WHEN** that user finishes a sign-in at the production connector application
- **THEN** the connector refuses it because the user's subject is not the allowed account

### Requirement: The allowed production account is not the administrator's
The administrator's account, which holds the budget's ADMIN role, SHALL NOT be the allowed account. No agent SHALL hold a sign-in credential of the allowed account (its identity-provider login, its sync-server session token, or an OAuth refresh token). An API token, which acts as that account only through its own client and grant, SHALL be held only by the client it was created for, as `production-identities` states.

#### Scenario: The administrator signs in
- **GIVEN** a production instance whose allowed account is the assistant's subject
- **WHEN** the administrator's account signs in at the production application
- **THEN** no code or token is issued

### Requirement: A production token is never an administrator's
In production the hosted entry SHALL validate the session token against the sync server at start and SHALL exit with a fixed error, before it listens, unless the token's user holds exactly the BASIC permission (so ADMIN, any other permission, a missing permission, and a token that cannot be validated all exit). The guard's other conditions SHALL NOT be treated as proof of the token's privilege.

#### Scenario: An administrator's token
- **GIVEN** the production guard is met and the token file holds Ken's ADMIN token
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error that does not name the token, and serves nothing

#### Scenario: A token without the BASIC permission
- **GIVEN** the sync server validates the token and its user holds neither ADMIN nor BASIC, or no permission at all
- **WHEN** the hosted entry starts in production
- **THEN** it exits with a fixed error and serves nothing

#### Scenario: A token that cannot be validated
- **GIVEN** the sync server rejects or does not answer the validation
- **WHEN** the hosted entry starts in production
- **THEN** it exits with a fixed error

#### Scenario: A loopback label with a public listener
- **GIVEN** `ACTUAL_SERVER_URL` is a loopback host (labelled `local`) and the listener is not loopback
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error, so a loopback forward to a production server cannot skip the production checks

### Requirement: Production network and exposure
A production instance SHALL run on its own Docker network reaching only the production sync server and the identity provider (the shared Auth0 tenant), with its own node, hostname and tailnet tag (reaching only the sync server, no inbound but Funnel), hardened as staging is, never on the host network or with `docker.sock`, a shared network or production's loopback. Its egress SHALL be limited by an enforced, reboot-proof rule using hostnames, not IP rules for the CDN-fronted tenant.

#### Scenario: The network check
- **WHEN** the deployment review runs `docker inspect` on the production container
- **THEN** its network mode is not `host`, it is on only its dedicated network, it publishes no port on the host, it mounts no `docker.sock`, and it runs as a non-root uid

#### Scenario: A tailnet host other than the sync server
- **WHEN**, from inside the production container, a connection is opened to a tailnet host other than the production sync server
- **THEN** it is refused, while Funnel still serves inbound requests

#### Scenario: Egress to anything else
- **WHEN**, from inside the production container, a connection is opened to the internet at large, a private address, a tailnet address other than the production sync server, or the Docker bridge gateway
- **THEN** it fails, while the production sync server and the identity provider still work

### Requirement: Production prerequisites before go-live
A production instance SHALL NOT be deployed or connected until each is recorded as done: the per-source limit proven through the exposure layer (sc-2278); the aggregate ceiling (sc-2265); the egress rule (sc-2203); uid-owned secret files; the OpenID backstop and roles (`production-identities`); the account split (sc-2069); a revocation drill on staging; and the image's source commit and digest.

#### Scenario: The ceiling must not lock Ken out
- **GIVEN** a flood from many sources
- **WHEN** the signed-in user signs in
- **THEN** the aggregate ceiling does not refuse the sign-in; if no global number can meet this, the /48 (IPv6) or /24 (IPv4) tier is used instead

#### Scenario: A prerequisite is missing
- **GIVEN** the egress restriction is not in place
- **WHEN** the production deployment is reviewed
- **THEN** the review does not approve it

#### Scenario: The data copy stays in the container
- **WHEN** the production container is removed
- **THEN** its data directory, readable only by the container's uid, is removed with it

#### Scenario: Snapshots and the data directory
- **WHEN** the deployment is reviewed
- **THEN** it states whether VPS snapshots or backups include the container's data directory, and a plaintext production copy in an offsite snapshot fails the review

#### Scenario: The data-directory name is not proof
- **WHEN** the deployment review runs `docker inspect`
- **THEN** the data mount is checked to be the container's own volume, in addition to the `production-remote` name

#### Scenario: A secret file owned by root
- **GIVEN** the production session token is owned by root and the container runs as another uid
- **WHEN** the container starts
- **THEN** it exits with a fixed error, and the runbook does not proceed

### Requirement: The production lockdown precondition is Ken's decision
The change SHALL state the dependency on the production lockdown (sc-563) both ways and SHALL NOT choose. If Ken keeps it, deployment waits. If he waives it, `production-identities` ("LOCKDOWN comes first") SHALL also change, and threat row 18 names the session token, signing key, client secret and plaintext copy. Until he answers, deployment is not approved.

#### Scenario: Waiving the lockdown
- **GIVEN** Ken chooses to waive the lockdown
- **WHEN** the production deployment is proposed
- **THEN** it is not approved until `production-identities` no longer requires the lockdown first and threat row 18 names those four assets

#### Scenario: Ken has not answered
- **GIVEN** Ken has not decided whether the lockdown is a precondition
- **WHEN** the production deployment is proposed
- **THEN** it is not approved and the open decision is named

### Requirement: One budget per instance
A hosted instance SHALL serve exactly one budget of one environment, with its own credentials and data directory (`<env>-remote`, created with mode 0700 by the same checks as the stdio entry), because the engine holds one loaded budget per process.

#### Scenario: A second budget is a second instance
- **GIVEN** two budgets to expose
- **WHEN** they are configured
- **THEN** each runs as its own instance with its own data directory and credentials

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

### Requirement: Exactly one identity
The authorization step SHALL sign the user in through one configured upstream identity provider and SHALL accept exactly one configured account identifier. It SHALL NOT accept a sign-in by emailed link or code, and the provider SHALL be configuration (issuer, client settings, account), not a constant in code.

#### Scenario: Another account
- **GIVEN** a sign-in at the upstream provider by an account other than the configured one
- **WHEN** the authorization step completes
- **THEN** no code or token is issued

#### Scenario: The configured account
- **WHEN** the configured account signs in
- **THEN** the flow completes and issues a code for the requesting client

### Requirement: Clients are registered, not open
The server SHALL serve one pre-registered confidential client, SHALL NOT expose dynamic client registration unless it is turned on by configuration, and SHALL match a redirect URI exactly against a configured allowlist (by default the documented Claude callback). Dynamic registration, when on, SHALL be limited to that allowlist.

#### Scenario: A foreign redirect URI
- **WHEN** an authorization request names a redirect URI that is not on the allowlist
- **THEN** it is refused and no code is issued

#### Scenario: Registration is off by default
- **WHEN** a client calls the registration endpoint on a default configuration
- **THEN** the endpoint does not exist

### Requirement: Host, origin and rate checks
The hosted entry SHALL refuse a request whose `Host` is not on the configured public hostname list, SHALL refuse a request carrying a browser `Origin` that is not on a configured allowlist, and SHALL rate-limit the authorization, token, revocation and MCP endpoints, per endpoint and per client id. The per-endpoint limit SHALL be kept per endpoint and per source address, on every endpoint and with no shared counter, so one source cannot use up the limit for the signed-in user.

#### Scenario: A rebinding host
- **WHEN** a request arrives with a `Host` that is not configured
- **THEN** it is refused before authentication

#### Scenario: A browser origin
- **WHEN** a request arrives with an `Origin` that is not allowed
- **THEN** it is refused

#### Scenario: One client over its limit
- **GIVEN** two clients, one of which exceeds its per-client limit
- **WHEN** both call the MCP endpoint
- **THEN** the first is refused with 429 and the second is served

#### Scenario: A flood
- **WHEN** a client sends more token requests than the limit in a minute
- **THEN** the extra requests are refused with 429

#### Scenario: A flood from one source spares another
- **GIVEN** one source has used up its limit on the authorization, token or revocation endpoint
- **WHEN** a second source calls the same endpoint
- **THEN** the second source is served and only the first is refused with 429

### Requirement: The request source is the proxy's client address
The source SHALL be the client address that the local proxy sets in `X-Forwarded-For` (the last entry is read), trusted only from a loopback peer; the table of sources SHALL stay bounded. The protection is not claimed to work until staging confirms the proxy supplies real client addresses.

#### Scenario: A forged forwarded address
- **WHEN** a caller adds its own earlier `X-Forwarded-For` entries, or sends the header from a non-loopback peer
- **THEN** the limit is still keyed by the address the proxy appended, or by the peer address, so the caller cannot choose its own key

#### Scenario: Many sources
- **WHEN** more distinct sources call than the table holds
- **THEN** the table keeps its bound by dropping the oldest source, and memory does not grow

### Requirement: A loopback peer without a usable address shares one source key
Where a loopback peer supplies no usable address the source SHALL be one shared `loopback` key, which brings back a shared limit, and the hosted entry SHALL record that (once per process, without the header value).

#### Scenario: No usable forwarded address
- **WHEN** a loopback peer calls an OAuth endpoint with a missing, empty or unparseable `X-Forwarded-For`
- **THEN** the request is keyed `loopback` and a `source-unresolved` record is written once, without the header value

### Requirement: An aggregate ceiling bounds each source prefix
On top of the per-source limit, an aggregate ceiling SHALL be kept per endpoint and per source prefix (the IPv4 /24 or IPv6 /48), counting only requests the per-source limit let through, with a default several times the per-source limit and set by configuration. It is a tier by prefix, never a global cap across all sources, so a flood from many prefixes cannot refuse the signed-in user's sign-in; the ceiling bounds one prefix, not the whole internet.

#### Scenario: A prefix flooding from many sources
- **GIVEN** the per-endpoint source limit and a lower prefix ceiling
- **WHEN** several sources in one /24 (or /48) together exceed the ceiling on an endpoint
- **THEN** the extra requests from that prefix are refused with 429, while the same endpoint still serves other prefixes

#### Scenario: A many-prefix flood spares a fresh source
- **GIVEN** a flood from many distinct prefixes, each within its ceiling
- **WHEN** a source in a prefix not yet seen signs in
- **THEN** the sign-in is not refused

#### Scenario: One noisy source does not use up its prefix
- **GIVEN** one source far over its own limit
- **WHEN** a neighbour in the same prefix calls the endpoint
- **THEN** the neighbour is served, because refused requests do not count toward the prefix

### Requirement: A valid access token skips the source and prefix counters
A `/mcp` request that carries a valid access token SHALL count only against the per-client limit and skip the source and prefix counters, because the connector arrives from shared egress ranges that other people's unauthenticated calls also use; unauthenticated `/mcp` attempts and every OAuth endpoint keep both tiers. The per-client limit is what protects the engine.

#### Scenario: A shared prefix can exhaust the OAuth tier
- **GIVEN** several sources inside the signed-in user's own prefix, or other callers on the connector's shared egress
- **WHEN** together they exhaust the tier for the OAuth endpoints
- **THEN** a `/token` refresh may be refused for a window, which costs availability, not data

#### Scenario: A signed-in call is not refused by a flood
- **GIVEN** a flood of unauthenticated `/mcp` and `/token` requests from the signed-in user's source and prefix
- **WHEN** the user's authenticated `/mcp` call arrives
- **THEN** it is not refused by the source or prefix counters

### Requirement: Only configured upstreams
The hosted entry SHALL make outbound requests only to the configured sync server and the configured identity provider, and SHALL fetch no URL named in budget data.

#### Scenario: A URL in a note
- **GIVEN** a transaction note that contains a URL
- **WHEN** a client lists the transaction
- **THEN** the server makes no request to that URL

### Requirement: Secrets live in read-only files
The server SHALL read its Actual credential, optional encryption key and signing key from configured files, and refuse to start when one is missing or readable by more than its owner. The Actual credential is exactly one of `ACTUAL_PASSWORD_FILE` or a session token in `ACTUAL_SESSION_TOKEN_FILE` (mode 0400). No secret SHALL appear on a command line, in a URL, a log, an error or a tool result.

#### Scenario: A loose secret file
- **GIVEN** the signing key file has mode 0644
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error that does not name the secret

#### Scenario: A session token instead of a password
- **GIVEN** `ACTUAL_SESSION_TOKEN_FILE` names a 0400 file and `ACTUAL_PASSWORD_FILE` is unset
- **WHEN** the hosted entry starts
- **THEN** it signs in to the sync server with the token

#### Scenario: A token file looser than 0400, or a password with it
- **GIVEN** the token file has mode 0600, or `ACTUAL_PASSWORD_FILE` is also set
- **WHEN** the hosted entry starts
- **THEN** it exits with a fixed error that does not name the secret

#### Scenario: Errors carry no secrets
- **GIVEN** the sync server rejects the credential
- **WHEN** a tool call fails
- **THEN** neither the response nor any log line contains the credential

### Requirement: The copy stays fresh
The hosted entry SHALL sync at start and on a configured interval (default five minutes), SHALL serialize those syncs with `sync_budget`, SHALL keep serving the last copy when a sync fails, and SHALL offer `get_sync_status` with the time of the last successful sync and whether the latest attempt failed.

#### Scenario: A failed sync
- **GIVEN** the sync server is unreachable
- **WHEN** a client calls `list_accounts` and then `get_sync_status`
- **THEN** the accounts come from the last copy, and the status shows the last success time and that the latest attempt failed

### Requirement: Access is recorded without data
The hosted entry SHALL record sign-ins, token issues, refreshes, revocations and refusals, and the name and status of each tool call, with the client id, the `token_id` when the caller used an API token, and the time, and SHALL NOT record tokens, token digests, secrets, tool arguments or budget data.

#### Scenario: A tool call is recorded
- **WHEN** a client calls `list_payees` with a search term
- **THEN** the record holds the tool name, status, client id and time, and not the search term or any payee

#### Scenario: A token call is recorded
- **WHEN** a token client calls `list_payees`
- **THEN** the record holds its client id and `token_id`, and neither the token nor its digest

### Requirement: Clients are supported only after they connect on staging
The connection checklist SHALL record, for each client (claude.ai, the mobile apps, Claude Duet), that it completed the OAuth flow and a tool call on staging before it is called supported, and SHALL settle these unverified assumptions there: which source addresses Anthropic's connector calls use and whether an edge allowlist is worth adding, the callback URL each client uses, and whether a pre-registered client is accepted.

#### Scenario: Duet is not assumed
- **GIVEN** nobody has connected Claude Duet to the staging instance
- **WHEN** the documentation is written
- **THEN** it does not claim Duet support, and lists the open items instead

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

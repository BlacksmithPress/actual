# Design

## Context

See proposal.md. Facts this rests on:

- The hosted entry (`actual-mcp-http`, `packages/mcp/src/remote.ts`) checks every `/mcp` bearer through the OAuth provider's `verifyAccessToken` (`oauth.ts`), which yields a client id and the subject. Grants (`grants.ts`) are looked up by (subject, client id), re-read on every call and fail closed to `budget:read`.
- The grants schema already allows only `budget:read` on the `*` client, so no `*` grant can give any client, a token client included, a write.
- The per-client rate limit (`ACTUAL_MCP_RATE_PER_CLIENT`) runs after authentication, and a valid bearer on `/mcp` skips the source and prefix counters.
- The hosted entry is stateless streamable HTTP, so a relay needs no session handling beyond passing headers through.
- Dynamic client registration (off by default) issues random UUID client ids; the pre-registered client id is configuration (`ACTUAL_MCP_CLIENT_ID`).

## Decisions

### 1. A token file, not a token store in the server
Tokens are entries in a JSON file named by `ACTUAL_MCP_API_TOKENS_FILE`: `{ "version": 1, "tokens": [{ "id", "sha256", "client", "expires_at" }] }`. The server only reads it; creating, listing and revoking is a root script in actual-hosting. This keeps write access to the token list off the server process: a compromised container cannot mint a token for itself. Unset means the feature is off and OAuth works as before.

### 2. The file is checked like the grants file, and fails closed harder
Read through one open descriptor on every call, as the grants file is. It must be a regular file (no symlink), owned by root (uid 0), not writable by group or others, and in a directory the server's process cannot write. Any failure (missing, unreadable, malformed, a schema error, wrong owner or mode) means **no API token is accepted**. That differs from the grants file, which fails to `budget:read`: a broken grants file still has an authenticated caller, a broken token file does not, so it must admit nobody. OAuth is unaffected. Each new fail-closed reason is recorded once to stderr, without contents.

### 3. Strict schema
`version` is 1; no unknown keys; `id` matches `^[a-z0-9][a-z0-9-]{0,62}$` and is unique; `sha256` is 64 lowercase hex and unique; `client` matches `^token:[a-z0-9][a-z0-9-]{0,62}$`; `expires_at` is an RFC 3339 UTC time no further ahead than `ACTUAL_MCP_API_TOKEN_MAX_DAYS` (default 365, a configurable default). Several entries may share a `client`, so a token can be rotated by adding a new one and then revoking the old one with no gap. An entry past its `expires_at` is simply refused; it does not invalidate the file.

### 4. Token format and matching
A token is `amcp_` followed by 43 base64url characters (32 random bytes). The prefix lets the server send a bearer to the token check or to OAuth without trying both, and lets secret scanners recognize a leak. The server computes SHA-256 of the presented bearer and looks the digest up; it never holds a plaintext token. A plain SHA-256 is enough because the tokens are 256-bit random, so the hash cannot be guessed back.

### 5. A token acts as the one allowed account through its own client
A matching token yields subject = the configured allowed account (`ACTUAL_MCP_ALLOWED_ACCOUNT`) and client id = the entry's `client`. No new identity is created, so "Exactly one identity" stands: a token is a second way for the same account to arrive, as another client. The grants file then decides what it may do:
- with only the `*` grant, it reads (`budget:read`);
- with no `*` grant and no exact grant, it has no scopes, as any client has today;
- writes need an exact grant for `token:<name>`.

The audit `subject` is that account, and every audit line and access record also carries `token_id` (the entry's `id`), so two tokens of one client can be told apart. In production that subject is the BASIC assistant's, so the sync server's own permission still caps what any token can do.

### 6. Token client ids are their own namespace
Token clients start with `token:`. The hosted entry refuses to start if `ACTUAL_MCP_CLIENT_ID` starts with `token:`, and dynamic registration never issues such an id (UUIDs). So an OAuth client can never pick up a token client's grant, and the reverse. A `token:` id is not a registered OAuth client, so the OAuth endpoints already refuse it.

### 7. Rate limits
Each token client has its own per-client counter (the existing `ACTUAL_MCP_RATE_PER_CLIENT`), so one runaway cron cannot use up another client's limit or the connector's. A bearer that does not match is unauthenticated and stays under the per-source and per-prefix counters, which bound guessing; guessing a 256-bit token is impractical anyway.

### 8. What modifies `mcp-remote` Decision 5
Decision 5 rejected "a static bearer token or secret URL (a connector cannot set one, it leaks into logs and cannot be revoked per client)". That reasoning was about Claude's connectors and still holds for them: they keep OAuth. These tokens are for a different client, a local relay that can set a header. Each objection is answered: tokens are never logged (only `token_id`), they are revocable one by one by deleting the entry (the next call is refused, no restart), they carry an expiry, and a URL token is still refused. A note is added to Decision 5 pointing here.

### 9. The bridge is a relay
`actual-mcp-bridge` is a new bin in `packages/mcp`. It reads newline-delimited JSON-RPC on stdin, sends each message to `ACTUAL_MCP_URL` as a streamable HTTP POST with `Authorization: Bearer <ACTUAL_MCP_TOKEN>`, and writes the answers to stdout. It does not import `@actual-app/api`, opens no budget and creates no data directory, so it starts in well under a second. It uses the SDK's client transport where that fits; no new dependency.

- **Target:** `https://` only, with no userinfo and no query. `http://` is allowed only for a loopback host (`127.0.0.1`, `::1`, `localhost`), for tests. Anything else is a fixed start error.
- **TLS:** for a non-loopback target the bridge exits at start when `NODE_TLS_REJECT_UNAUTHORIZED` is `0`, and sends the token only over TLS verified against the target's host name. A proxy is used only as an HTTPS `CONNECT` tunnel (the certificate is still checked against the target); a loopback target uses no proxy. Otherwise a shell-wide dev workaround on public Wi-Fi would hand the production token to anyone on the network.
- **Token:** from `ACTUAL_MCP_TOKEN`, as the story asks, because Kiro Crew's MCP configuration passes environment values (filled from Kiro Crew's own vault, or its user-level configuration file). It must match `^amcp_[A-Za-z0-9_-]{43}$`. It is never printed, logged, put in a URL, or included in an error. Against the threat that matters (other processes running as Ken, threat row 32) a 0600 token file would be no stronger, so the environment is kept.
- **stdout:** JSON-RPC only. Diagnostics go to stderr, as fixed texts without the token or response bodies.
- **Time bound, longer than the hosted one:** the hosted entry answers every tool call within `ACTUAL_MCP_TOOL_TIMEOUT_SECONDS` (spec PR #527: default 30, at most 30), with its own `category=timeout` answer and, for a started write, the `write_id`. The bridge waits `ACTUAL_MCP_BRIDGE_TIMEOUT_SECONDS` (default 35, allowed 31 to 120; anything else stops the start), so that answer reaches the client unchanged. The bridge's own timeout fires only when the network stalled.
- **Errors in #527's format:** every error the bridge makes itself reads `<method or tool>: category=<c> retryable=<true|false> <fixed text>`, with no response body:

| Cause | Category | Retryable |
| --- | --- | --- |
| No connection made (DNS, refused, TLS failure): nothing was sent | `unreachable` | true |
| Dropped after sending, or a 5xx, on a read | `unreachable` | true (after the one retry) |
| Dropped after sending, or a 5xx, on anything else | `unreachable` | false: "the outcome is unknown; check `list_writes` before retrying" |
| The bridge's own time bound, on a read | `timeout` | true |
| The bridge's own time bound, on anything else | `timeout` | false: "the outcome is unknown; check `list_writes`" |
| 401 | `session_expired` | false: "token revoked or expired" |
| 429 (the hosted entry refuses before any tool runs) | `refused` | true: "rate limited; retry later". An exception to #527's D5 table, like its "another write is still running" |
| A redirect (3xx) | `refused` | false |

  A started write is never `retryable=true`. A gateway 502 or 504 can come after the proxy forwarded the request, so a 5xx counts as possibly started.
- **Retry:** only when the connection drops (or a 5xx comes back) for a request that is a read, once: `initialize`, `ping`, `tools/list`, or a `tools/call` whose tool is not `write_`-prefixed and was annotated `readOnlyHint: true` in the last `tools/list` the bridge relayed. `write_undo` is `write_`-prefixed, so it is never retried. If the bridge has seen no tool list yet, a `tools/call` is not retried. A JSON-RPC batch is retried only when every element is a read.
- **Redirects:** none are followed (`redirect: 'error'` on the request; the SDK's default policy still follows same-origin redirects). A 3xx is an error, so the token is never sent to another URL.

Room for sc-2665 (attachments): the bridge sees each `tools/call` before it forwards it, so a later change can read a local file named in an argument and send it as base64 at that point. This change specifies nothing about it; the bridge forwards every argument unchanged. The hosted entry's request size limit and the path rules are sc-2665's to decide.

### 10. Where a production token may live, and who can use it
`production-identities` keeps the assistant's session token in one vault item and one host file, with no copy on the Mac. An API token is a different credential: it reaches only the hosted connector, only as a named client, and only with that client's grant. Its plaintext is shown once by the script, to Ken, and then lives only in the secret store of the client it was made for (such as the Kiro Crew vault) or that client's user-level configuration file (mode 0600, outside every repository and every cloud-synced or backed-up folder), and optionally an item in Ken's "Ken Assistant" vault. Never in the "Actual Agents" 1Password Environment, a repository, an agent session's settings or transcript, or the server.

`production-identities` says no production credential is left in a local launcher. That rule is modified for the bridge only: the bridge still reaches production only through the hosted connector, and its token is bounded by its grant.

**What the deny rule does not do.** A bridge configured for production is named `actual-production-bridge`, and the committed `deniedMcpServers` list denies that name. That only stops an agent session under this repository from starting it by accident. Any agent or process running as Ken on the Mac (Claude Code, Codex, Cursor, without a sandbox) can read Kiro Crew's configuration or a running bridge's environment and use the token directly. While a production token is configured, every such agent can read production, and write whatever the token's grant allows. Ken accepts this explicitly (Decisions for Ken 1), or does not configure a production token.

### 11. Production follows the go-live decision already taken, and only Ken mints
Ken decided on 2026-11-02 that the hosted production connector does not wait for LOCKDOWN (sc-563). Production API tokens use the same connector. Because the file holds only hashes, root on the VPS reading it gains nothing; root writing it can add a token, but root can already read the session token the connector uses (threat row 18), so this adds no reach beyond what that decision accepted.

Minting a production token is a production change: **only Ken runs `create` on `production-remote`**, and the plaintext never passes through an agent's terminal or transcript. Agents may run `list` and `revoke` there, because both only remove or show access. Deploying the file on production is Ken's approval, as any production change.

### 12. Small implementation rules
- The hosted entry checks `^amcp_[A-Za-z0-9_-]{43}$` before it opens the token file, so unauthenticated junk does not touch the file, and reuses the grants reader's lstat, mtime, size and inode cache.
- A refusal of an expired entry records its `token_id`, so use of a stolen token after expiry is visible.
- The reader takes the expected owner uid as a parameter, so CI (non-root) can test the owner check.
- A call admitted before a `revoke` completes, a write included; revocation applies to the next request.
- An invalid `ACTUAL_MCP_API_TOKEN_MAX_DAYS` (not a positive integer) stops the start. Lowering it below an entry's remaining life makes the whole file invalid and refuses every token, so the hosting script warns before it does that and the runbook says so.
- Because the token's subject must be the provider's `sub` (grants are keyed by it, and audit lines record it), the hosted entry refuses to start with `ACTUAL_MCP_API_TOKENS_FILE` set when `ACTUAL_MCP_ALLOWED_ACCOUNT` contains `@`. Production already requires a `sub`.

### 13. Expiry is visible before it bites
`get_sync_status`, called with an API token, also returns `token_expires_at`, the matched entry's `expires_at`. It is absent for OAuth callers and never carries the token or its digest. A cron can warn Ken ahead of the lapse; no notification system or threshold is added.

## Tasks outside this repository (actual-hosting)

Listed here; they are done in actual-hosting under sc-5757, not in this PR:

- `mcp-token` script (create, list, revoke), run as root on the VPS per instance (`staging-remote`, `production-remote`):
  - **create** `<client> [--days N]` (default 90, never above the server ceiling): generates 32 random bytes, prints the plaintext token once to the terminal and nowhere else, and adds `{id, sha256, client, expires_at}`. On `production-remote` only Ken runs it, in his own terminal.
  - **list:** id, client, expires_at, and whether expired; never the hash or a token.
  - **revoke** `<id>`: removes that entry.
  - Every change writes a temporary file in the same directory, sets root ownership and mode 0644, fsyncs and renames it over the old file, so the server never reads a half-written file. It warns before writing an entry that a lower ceiling would invalidate. Tests for all three, including a revoked token refused on the next call against a running staging instance.
- Compose: mount the token file's **directory** read-only into each instance (a file bind mount would pin the old inode and hide revocations) and set `ACTUAL_MCP_API_TOKENS_FILE`. The directory is root-owned and not writable by the container's uid.
- Runbook and LOCKDOWN rows: the token file per instance, the script, who holds each token's plaintext, the revocation steps (threat model), and the ceiling warning. A review check that no `sha256` appears in both instances' files.
- Production: the same, under Ken's approval for the production deploy.

## Risks / Trade-offs

- **A long-lived credential on a laptop.** Bounded by the grant (reads by default), the expiry ceiling, per-token revocation and the audit `token_id`. A stolen Mac means revoking its tokens.
- **Every agent on the Mac can use it** (Decision 10, threat row 32). Not mitigated by this change; accepted by Ken or not configured.
- **A second way in.** The token path adds code to the authentication step. It is small (prefix, hash, file check) and fails closed.

## Decisions for Ken

1. **Accept that any agent on the Mac can read production while a production token is configured.** Kiro Crew becomes a production path (Ken asked for this on 2026-11-28), and because agents run as Ken without a sandbox, every agent on the Mac can read Kiro Crew's configuration and use the token: reading the budget, and writing whatever its grant allows. Recommended: accept it with reads only (no write grant for a token client), each write grant a separate, deliberate grants-file change; or do not configure a production token.
2. **Settled by review, recorded:** the token comes from the environment (filled from the Kiro Crew vault or its 0600 user-level configuration); a 0600 bridge token file is not added, since it is no stronger against processes running as Ken. Expiry: 365-day ceiling, 90-day default.

Decision 1 does not block the spec or the staging work. It is asked through the Director before the production deployment.

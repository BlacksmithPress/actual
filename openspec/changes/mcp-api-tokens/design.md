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
- **Token:** from `ACTUAL_MCP_TOKEN`, as the story asks, because Kiro Crew's MCP configuration passes environment values. It must start with `amcp_`. It is never printed, logged, put in a URL, or included in an error. The environment is visible to Ken's own processes; that is accepted for a token whose reach the grant limits (threat row 28).
- **stdout:** JSON-RPC only. Diagnostics go to stderr, as fixed texts without the token or response bodies.
- **Time bound:** 30 seconds per request. On timeout the bridge answers the request with a JSON-RPC error. For a read it says the call can be retried. For a write it says the outcome is unknown and to check `list_writes` before retrying, as sc-5739 requires: a timed-out non-idempotent write is never called safely retryable.
- **Retry:** only when the connection drops before any response, only once, and only for a request that is a read: `initialize`, `ping`, `tools/list`, or a `tools/call` whose tool is not `write_`-prefixed and was annotated `readOnlyHint: true` in the last `tools/list` the bridge relayed. `write_undo` is `write_`-prefixed, so it is never retried. If the bridge has seen no tool list yet, a `tools/call` is not retried.
- **Redirects:** none are followed. A 3xx is an error, so the token is never sent to another URL.
- **401:** answered with the fixed text "token revoked or expired". 429 and 5xx are passed on as errors with a retry hint and no body.

Room for sc-2665 (attachments): the bridge sees each `tools/call` before it forwards it, so a later change can read a local file named in an argument and send it as base64 at that point. This change specifies nothing about it; the bridge forwards every argument unchanged. The hosted entry's request size limit and the path rules are sc-2665's to decide.

### 10. Where a production token may live
`production-identities` keeps the assistant's session token in one vault item and one host file, with no copy on the Mac. An API token is a different credential: it reaches only the hosted connector, only as a named client, and only with that client's grant. Its plaintext is shown once by the script, then lives only in the configuration of the client it was made for (Kiro Crew on Ken's Mac) and, optionally, an item in Ken's "Ken Assistant" vault. Never in the "Actual Agents" 1Password Environment, a repository, a Claude Code session's settings, or the server. A bridge configured for production is named `actual-production-bridge`, and the committed `deniedMcpServers` list for agent sessions denies that name, so a development agent session never starts it with a production token.

### 11. Production follows the go-live decision already taken
Ken decided on 2026-11-02 that the hosted production connector does not wait for LOCKDOWN (sc-563). Production API tokens use the same connector. Because the file holds only hashes, root on the VPS reading it gains nothing; root writing it can add a token, but root can already read the session token the connector uses (threat row 18), so this adds no reach beyond what that decision accepted. Deploying the file on production is still a production change, so it is Ken's approval.

## Tasks outside this repository (actual-hosting)

Listed here; they are done in actual-hosting under sc-5757, not in this PR:

- `mcp-token` script (create, list, revoke), run as root on the VPS per instance (`staging-remote`, `production-remote`):
  - **create** `<client> [--days N]` (default 90, never above the server ceiling): generates 32 random bytes, prints the plaintext token once to the terminal and nowhere else, and adds `{id, sha256, client, expires_at}`.
  - **list:** id, client, expires_at, and whether expired; never the hash or a token.
  - **revoke** `<id>`: removes that entry.
  - Every change writes a temporary file in the same directory, sets root ownership and mode 0644, fsyncs and renames it over the old file, so the server never reads a half-written file. Tests for all three, including a revoked token refused on the next call against a running staging instance.
- Compose: mount the token file's directory read-only into each instance and set `ACTUAL_MCP_API_TOKENS_FILE`. The directory is root-owned and not writable by the container's uid.
- Runbook and LOCKDOWN rows: the token file per instance, the script, who holds each token's plaintext, and the revocation steps (threat model). A review check that no `sha256` appears in both instances' files.
- Production: the same, under Ken's approval for the production deploy.

## Risks / Trade-offs

- **A long-lived credential on a laptop.** Bounded by the grant (reads by default), the expiry ceiling, per-token revocation and the audit `token_id`. A stolen Mac means revoking its tokens.
- **The environment variable.** Same-user processes on the Mac can read it. A token file for the bridge would be stricter; deferred unless the Security Analyst asks (Decisions for Ken, 2).
- **A second way in.** The token path adds code to the authentication step. It is small (prefix, hash, file check) and fails closed.

## Decisions for Ken

1. **Kiro Crew becomes a production path for an agent** (Ken asked for this on 2026-11-28; recorded so it is explicit). Recommended: reads only by default; any write grant for a token client is a separate, deliberate grants-file change.
2. **Token from the environment (as the story says) or from a 0600 file?** Recommended: the environment now, as asked; revisit if the Security Analyst finds Kiro Crew's configuration readable by other tools.

Neither blocks the spec or the staging work. Both are asked through the Director before the production deployment.

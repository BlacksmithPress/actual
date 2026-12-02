# Threat model: the hosted MCP server

Scope: the hosted entry of the fork's MCP server (`mcp-remote`) on staging and, from the production slice (sc-2215), on production, and from `mcp-api-tokens` (sc-5757, sc-5775) its per-client API tokens and the local `actual-mcp-bridge` relay (rows 25 to 34). Write tools are covered by the grants (`mcp-server`) rather than here. This note is reviewed by the Security Analyst before any code, and is updated with each slice.

## Assets

- **Budget data** in the instance's local copy: plaintext transactions, balances, payees and notes (sensitive).
- **The Actual credential** (today the shared sync-server password, which opens every budget on that server and can change the password) and, if the budget is end-to-end encrypted, **the encryption key**. Holding the key on the server weakens end-to-end encryption.
- **The signing key and the token state file** (hashed refresh tokens and the registered client): possessing them lets an attacker act as Ken at this server.
- **The pre-registered client's secret** (Anthropic holds a copy) and **the identity provider's client id and secret**: they let an attacker impersonate the connector or this server's sign-in step.
- **Ken's upstream identity** at the identity provider.

## Actors and trust boundaries

- **Anthropic's infrastructure** calls the endpoint on Ken's behalf. Trusted to relay Ken's authorization, not to be the only control.
- **The public internet** can reach the endpoint (and only that endpoint; the Actual servers stay private).
- **Any agent session on Ken's account** sees the connector in its tool list. Agents are trusted less than Ken: they can read his mail and have root on the VPS until it is revoked (LOCKDOWN).
- **Budget text** (payees, notes, names) is untrusted input that reaches a model.
- **The VPS host** is shared by staging and production; a compromise of the container must not reach production.

## Threats and mitigations

| # | Threat | Mitigation in this change | Residual risk |
|---|---|---|---|
| 1 | An unauthenticated caller reads budget data | Every MCP request needs a valid OAuth access token bound to this resource and holding `budget:read`; 401 otherwise; no tokens in URLs | A bug in the SDK router or our provider; covered by tests and review |
| 2 | Token theft or replay | Short-lived access tokens, refresh tokens that expire (30 days at most) and are hashed and revocable, audience binding, TLS from the exposure layer | A stolen refresh token works until it expires or is revoked: rotate the key |
| 3 | A second person signs in | Exactly one configured upstream account; no emailed link or code (agents read mail) | The upstream account itself: its passkey or 2FA is an operational precondition recorded in the checklist, not enforceable in code |
| 4 | An attacker registers a malicious client | One pre-registered client; no dynamic registration by default; exact redirect-URI allowlist; PKCE | If dynamic registration is later enabled, it is limited to the allowlist |
| 5 | An authorization-code or redirect hijack | Exact redirect match, PKCE, short-lived single-use codes | None beyond protocol bugs |
| 6 | DNS rebinding or a browser-driven request | `Host` allowlist; refuse a browser `Origin` that is not allowed | Connector traffic is server to server, so this is defense in depth |
| 7 | Denial of service (the singleton engine is slow to restart) | Rate limits per source address and endpoint (so a flood from another source cannot lock the real user out), and per client id, on the authorization, token and MCP endpoints; paged, size-capped results; read-only so no write queue | A determined flood still ties up the one engine; the cost is availability, not data. The per-source limit does not stop a caller who shares Ken's address (carrier NAT, the same IPv6 /64), nor many sources (a botnet, or one /48 holding 65k /64 keys); a coarse ceiling per endpoint and source prefix (/24 or /48, sc-2265) bounds one prefix, and a `/mcp` call with a valid token skips the source and prefix counters (per-client limit only), so unauthenticated floods from the connector's shared egress cannot refuse it, but nothing bounds a flood over many prefixes (a global cap would let such a flood lock the user out). Cycling more than 10,000 sources through the table drops the oldest-inserted key, which resets any counter, an attacker's included. If the proxy supplies no address, every caller shares one `loopback` key (logged once as `source-unresolved`) until staging confirms real addresses (task 6.2) |
| 8 | The container is compromised and the credential is read | Secrets in read-only mounted 0400 files, never env values; a non-root, no-capability, read-only container with no `docker.sock` (deployment slice); read-only engine so the process cannot push | The stored credential is itself a full-access password until a per-budget identity exists (sc-1555); hence staging only |
| 9 | The signing key leaks | Rotating it invalidates every token; the key is a secret file | Until rotated, tokens it signed are valid |
| 10 | Prompt injection through budget text | The existing hygiene: structured results, text under `text`, stripped control, zero-width and bidi characters, 200-character fields, no URL fetching, paging and the response cap | Injection cannot be eliminated; the read-only, staging-only scope limits what a steered model can do |
| 11 | A steered or buggy model tries to write | No write tools exist in this entry; `--writes` is a usage error; the engine is read-only, so nothing is pushed or uploaded | None through the server; the credential is covered by 8 |
| 12 | The server is used as a request forwarder | It fetches no URL named in budget data; its only outbound calls are the sync server and the identity provider | A configuration mistake pointing it elsewhere |
| 13 | Secrets leak through logs or errors | Fixed error texts, scrubbing with the secrets list, no tool arguments or results in logs, secrets only in files | Operator-added logging |
| 14 | A new path to budget data for every agent session | Staging: the connector is within what agents already reach. Production: the account split (sc-2069) first, so a fresh agent session lists no production tool; the allowed account is the assistant's, whose credentials no agent holds | Production breaks "agents can't reach production" for whoever holds Ken's assistant sign-in; Ken's explicit decision and a LOCKDOWN entry, see 18 |
| 15 | Stale data is trusted | Sync on start and on an interval; `get_sync_status` shows the last success and the last failure | A budget changed seconds ago may not show yet |
| 16 | A compromised container reaches production | The container runs on its own Docker network that reaches only the staging sync server: never `network_mode: host`, never a network or loopback address production's containers use (production's Actual listens on `127.0.0.1:5075` on the same host); outbound traffic limited to the staging sync server and the identity provider; checked with `docker inspect` in the deployment review | A mistake in the compose file; hence the review check |
| 17 | Production is served by mistake, or by the stdio override | The production guard: a dedicated flag, a session token (never the password), a subject identifier as the account, the `production-remote` directory; the stdio `ACTUAL_MCP_ALLOW_PRODUCTION` does not count | An operator who sets the flag on purpose; the deployment review checks the configuration |
| 18 | An agent with VPS root reads the production secret files or plaintext copy | Files owned by the container's uid and 0400/0600; a data directory readable only by that uid; the lockdown (sc-563) removes agent root | **Depends on Ken's open decision:** if the lockdown is a precondition this is removed before go-live; if waived, `production-identities` must also be changed (its lockdown-first rule), and agents with root can read the session token, the signing key, the client secret and the plaintext copy, which Ken accepts |
| 19 | A compromised production container exfiltrates the copy or reaches the host or tailnet | Mandatory egress control (sc-2203): the sidecar's Tailscale traffic by named destinations, the MCP process limited to the sync server and the tenant by a hostname allow-list (no IP rules for the CDN-fronted tenant); the node's own tailnet tag may reach only the production sync server, no inbound but Funnel; dedicated network, no host network, no `docker.sock`, loopback of production never used | A mistake in the rule; hence the `docker inspect` and from-inside connection checks |
| 20 | The staging instance or tenant is used to reach production, or the reverse | Separate tenant, client, account, node, hostname, network and data directory; the review fails if any value is shared | Shared VPS and Docker daemon (accepted, as for staging) |
| 21 | The production sign-in is phished or the administrator is used | The allowed account is the BASIC-role assistant, not the ADMIN; passkey or authenticator app required; sign-ups and social logins off; no agent holds its credentials | The assistant's own device and passkey |
| 22 | A flood spread over many sources guesses the client secret | Per-source limit proven on staging (6.2) and a coarse ceiling per endpoint and source prefix, /24 or /48 (sc-2265), counting only requests the source limit let through | A flood over many prefixes is not bounded in total, because a global cap would refuse the real user; a caller inside Ken's own prefix, with several sources, or anyone on the connector's shared egress ranges (they add Ken's URL as a connector in their own account) can exhaust the tier for the OAuth endpoints, so a `/token` refresh may be refused until the window ends: an availability cost only. Secret size and PKCE make guessing impractical either way |
| 23 | An ADMIN token is placed in the token file | The entry validates the token against the sync server at start and exits if its user is ADMIN or it cannot be validated | The check trusts the sync server's answer |
| 24 | A `local`-labelled server bypasses the production checks | The entry refuses a loopback server with a non-loopback listener | A loopback forward with a loopback listener is not public |
| 25 | An API token (`mcp-api-tokens`, sc-5757) is stolen from the client that holds it (Kiro Crew's configuration on Ken's Mac) | The token acts only as its own `token:` client, so the grants file limits it (reads unless a grant names that client); it expires within the file's ceiling; removing its entry stops it on the next call; audit lines carry its `token_id` | Until it is revoked, the thief can do what its grant allows. Reads expose budget data |
| 26 | The token file is changed by the container to mint a token | The file is root-owned, not writable by group or others, in a directory the container cannot write; the server only reads it; any failed check accepts no token | Root on the VPS can add a token; root can already read the connector's session token (row 18), so no new reach |
| 27 | The token file leaks | It holds only SHA-256 digests of 256-bit random tokens, which cannot be reversed | None in practice |
| 28 | The bridge leaks its token | stdout carries JSON-RPC only; the token is never printed, logged, put in a URL or included in an error; no redirect is followed, same-origin included; `https` only, except loopback for tests | See 32 for processes running as Ken |
| 29 | A token client takes an OAuth client's grant, or the reverse | Token clients start with `token:`; the entry refuses a pre-registered client id with that prefix and dynamic registration issues UUIDs; no `*` grant can hold a write | A grants-file mistake that grants a write to the wrong exact client |
| 30 | A cron floods the engine with a token | Its own per-client limit; other clients and the connector keep theirs | The engine is still one process |
| 31 | A dropped, timed-out or 5xx-answered write is resent and applied twice | The bridge resends only reads; a write that may have started (drop after sending, 5xx, its own timeout) is `retryable=false` with "check `list_writes`"; the bridge waits longer than the hosted entry's limit, so the hosted answer with its `write_id` arrives | A client that ignores the error and resends anyway |
| 32 | Another agent or process running as Ken on the Mac reads the production token (Kiro Crew's configuration, a running bridge's environment) and calls the connector directly | None in this change: `deniedMcpServers` only stops an accidental start of `actual-production-bridge` in sessions under this repository; agents run as Ken without a sandbox. The grant limits what the token can do (reads by default) | **Accepted by Ken or no production token is configured** (design Decisions for Ken 1): every agent on the Mac can read production, and write what the grant allows, while the token is configured |
| 33 | The token is captured by an interceptor (`NODE_TLS_REJECT_UNAUTHORIZED=0` inherited from a dev shell, a hostile network, a proxy) | The bridge exits at start when certificate checks are off for a non-loopback target, verifies TLS against the target host, and uses a proxy only as a `CONNECT` tunnel | A compromised trust store on the Mac |
| 34 | An agent mints a production token and the plaintext lands in its transcript | Only Ken runs `create` on `production-remote`, in his own terminal; agents may only `list` and `revoke` | An agent with root on the VPS ignoring the rule (row 18) |
| 35 | The agent mirror's service account token (`mcp-api-tokens` Decision 14, sc-5960) is read from the login Keychain by a process running as Ken and used from another machine | The service account has read-only access to the mirror vault only; the mirror never holds the assistant's session token or an ADMIN credential, and Ken leaves banking, VPS and deploy-approval items untagged; revoking the service account stops it everywhere | The token is portable, any process running as Ken can ask the Keychain for it, and it reads every tagged item, not only the bridge's token (one shared set, no per-bot scope). Until revoked, the holder has at least the API token's reach (row 32). Ken chose this on 2026-12-01 ("Decisions for Ken" 3) |
| 36 | A secret leaks through an argument list, a file, a log, the client's configuration or the bridge's output | The entry holds only an item title and a field name; `agent-secret` passes references, never values, and prints no value; the value exists only in the bridge's environment; `op run` masks secret values in the output | None known |
| 37 | The bridge, or anything it starts, inherits the mirror's service account token | `agent-secret run` removes `OP_SERVICE_ACCOUNT_TOKEN`, `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` with `env -u` before the bridge starts | The bridge's own environment still holds its API token (row 32) |
| 38 | A failure starts the bridge with a missing, stale or placeholder token | `agent-secret` exits with a fixed code (66, 70, 75, 77) or `op run` fails, and the bridge is not started; the entry holds no fallback value | A token that is still valid but due for rotation keeps working until it is revoked |
| 39 | Bridge starts use up the account-wide service account quota (1,000 requests a day on individual and Families plans), which every `agent-secret` user shares | Each start makes only the requests to resolve and read one item; `agent-secret` exits 75 instead of retrying | A client restarting the bridge in a loop can use up the day's quota, and every agent's `agent-secret` fails until it resets |
| 40 | Unreviewed code runs as the bridge or as `agent-secret` | The bridge runs only from the dedicated build checkout, pinned to a reviewed `development` commit, never from a working checkout; `agent-secret` runs from its own installation and is reviewed in its own repository | Any process running as Ken can edit either and the next start runs that code with the token; that adds no reach beyond row 35 |

## Residual risks accepted for staging

Also accepted from the OAuth slice: the SDK compares the pre-registered client secret with `!==` (not constant time), which the per-endpoint rate limit and a 256-bit-class secret make impractical to exploit; and the upstream ID token's signature is not re-verified because it arrives directly from the provider's token endpoint over TLS (OIDC Core 3.1.3.7). A sign-in started by an attacker cannot deliver a code anywhere but the allowlisted redirect URI, where the client's own `state` check rejects it.

A public endpoint to a plaintext copy of the staging budget; the shared sync-server password stored on the server; availability depending on one process. Each is acceptable for staging data. For production the shared password is replaced by the assistant's session token, and the plaintext copy stays in the container's data directory only, removed with it; availability on one process stays accepted. What remains for production is threat 18, Ken's decision.

## Revocation, in order

1. **Turn off the exposure** (the Funnel or tunnel). This cuts every caller at once.
2. **Disconnect the connector** in Claude.
3. **Rotate the signing key, delete the token state file, and restart** (every token and refresh token dies).
4. **Stop and remove the container, and delete its data directory** (the plaintext budget copy).
5. **If a compromise is possible:** change the staging sync-server password (the stored credential), rotate the pre-registered client's secret (and tell Claude), and revoke the identity provider's client secret.

## Production revocation

The five steps above apply to the production instance unchanged and in the same order, plus: revoke the assistant's session token on the production sync server (changing the role or removing the user in the tenant also cuts it), and remove the assistant user at the production tenant or disable its passkey. Disconnect the connector in Claude first when only the connector is to stop.

## API token revocation (sc-5757)

1. **One token:** run the hosting script's `revoke <id>`; the next call with it is refused, no restart.
2. **Every token at once:** remove or empty the token file (or unset `ACTUAL_MCP_API_TOKENS_FILE` and restart); every token is refused and OAuth keeps working.
3. **If the Mac is lost:** revoke every token whose client lives on it, then remove those clients' grants.

Rotating the signing key does not revoke API tokens. A call admitted before a revoke, a write included, completes; revocation applies to the next request. Lowering `ACTUAL_MCP_API_TOKEN_MAX_DAYS` below an entry's remaining life invalidates the whole file, which refuses every token.

## Agent mirror revocation (sc-5960)

1. **The mirror's service account token may have leaked, or the Mac is lost:** Ken revokes that service account in 1Password (op-agent-mirror's own steps). Every `agent-secret` start on that Mac, the bridge's included, then fails.
2. **Rotate what the mirror held,** starting with the API token:
   1. Mint a new token for the same `token:` client and save it in the tagged item.
   2. Sync the mirror.
   3. Restart Kiro Crew.
   4. Remove only the old token's entry, by its id, in the production console.
   5. Check the old token is refused, the new one answers, and the other entries remain.
3. **Routine rotation of the API token:** the same steps as 2.

## What the deployment slice must add to LOCKDOWN

New inventory rows for: the MCP container; its exposure node identity; the signing key; the token state file; the pre-registered client and its secret; the identity provider's client id and secret; and the Actual credential it holds. The persistence check covers the container and the exposure state. Revocation follows the five steps above. The container's network isolation (threats 16 and 19) is part of the review. For production the rows are repeated for the production container, node, signing key, state file, client secret, tenant client secret and session token, plus the egress rule. Deploying is a production-host change under Ken's gate (shared VPS and Docker daemon).

## To be settled by staging verification

Anthropic's source addresses and whether an edge allowlist is worth adding; each client's OAuth callback (claude.ai, the mobile apps, Claude Duet); whether a pre-registered client is accepted by the connector beta. Until then none of them is assumed.

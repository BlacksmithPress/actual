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
`production-identities` keeps the assistant's session token in one vault item and one host file, with no copy on the Mac. An API token is a different credential: it reaches only the hosted connector, only as a named client, and only with that client's grant. Its plaintext is shown once by the script, to Ken, and then lives only in the secret store of the client it was made for (such as the Kiro Crew vault) or that client's user-level configuration file (mode 0600, outside every repository and every cloud-synced or backed-up folder), a 1Password Environment that only that client's read-only service account reads (Decision 14), and optionally an item in Ken's "Ken Assistant" vault. Never in the "Actual Agents" 1Password Environment, a repository, an agent session's settings or transcript, or the server.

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

### 14. A shared launcher gives a program its secret from an agent Environment (sc-5960)

Kiro Crew worker sessions (the Paperwork bot) start MCP servers from the raw configuration, so the bridge receives a literal `secret://` value and exits; regular chats resolve it (sc-5786). The answer Ken agreed to on 2026-11-29 ("Decisions for Ken" 3): a program reads its secret from a 1Password Environment through a read-only service account, whose token is in one macOS login Keychain item, and a small shared launcher reads one named secret at start and starts the program with it.

**Scope.** The first and, for now, only program that takes its secret this way is `actual-mcp-bridge` in Kiro Crew's `actual-production-bridge` entry. The bridge does not change: it still reads `ACTUAL_MCP_TOKEN`. Other programs keep their current secret source until each moves under its own story; the launcher needs no change for them.

**One Kiro Crew entry, one service account.** Kiro Crew has a single `actual-production-bridge` entry that serves both regular chats and Paperwork workers, so both start the bridge through the launcher with the Paperwork bot's service account. That account gets its own Environment holding only what the Paperwork bot needs (for now, only the bridge's API token). It is not the "Actual Agents" Environment, which stays staging-only. Another program later gets its own Environment, service account and Keychain item; it shares only the launcher.

**What the Environment and service account may hold.** Read access to its own Environment only: no vault, no permission to create vaults, no other Environment. Never banking credentials, VPS or SSH access, the assistant's production session token or any ADMIN credential (`production-identities` "One rule for where the credential lives"), or anything that can approve or run a production deploy. Items in Ken's Private vault are out of reach as well: 1Password does not let a service account be given a Private vault. These exclusions are design rules; the ones Ken was shown are quoted in "Decisions for Ken" 3. The "no service account" rule of `production-identities` Decision 2 is about the assistant's credential, which stays where it is; it does not cover an API token.

**The launcher.**

- Invocation: `agent-secret-launcher --keychain-service <name> --keychain-account <name> --environment <name> --secret <VARIABLE> -- <program> [args...]`. None of these is a secret. The client's configuration names the launcher as the command; non-secret settings such as `ACTUAL_MCP_URL` stay in the client's `env`.
- It reads the service account token with `/usr/bin/security find-generic-password -s <service> -a <account> -w <login keychain>` (the login keychain's path under `~/Library/Keychains/`), so an item with the same name in another keychain is not used. The absolute path keeps a `security` earlier on `PATH` from answering; the test replaces the commands through the module's exported function, not through `PATH` or the environment.
- It lists the Environment with `op environment secret list <name> --reveal --format json` (1Password CLI 2.42.0 or later), with `op`'s cache turned off explicitly (`--cache=false`; the exact flag form is checked in task 5.3). It keeps the one named variable and drops the rest. The stable CLI has no single-variable read: `op environment read` also prints every value and, by 1Password's "Read environment variables" page, is deprecated and to be removed on 2027-01-20; `op run --environment` would load every variable of the Environment into the program. A 2.44.0 beta adds `op environment secret get` by name; once it is generally available the launcher switches to it, so the other values never reach the launcher's memory (task 5.3). The exact JSON field names are checked against the installed CLI when the launcher is built.
- **The helpers' environment is an allowlist.** `security` gets only `PATH` and `HOME`; `op` gets only `PATH`, `HOME` and `OP_SERVICE_ACCOUNT_TOKEN`. No inherited `OP_` variable reaches either. 1Password documents that `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` take precedence over `OP_SERVICE_ACCOUNT_TOKEN`, so an inherited pair would make `op` ask a server someone else chose, and `OP_DEBUG` would add debug output. The stdout and stderr of both helpers are always piped, on success as well as failure; stdout is parsed and stderr is discarded.
- **Each helper has a time bound** of 30 seconds. A Keychain dialog, a locked keychain or a stalled network ends in a killed helper and a fail-closed exit, not an unattended start that hangs.
- **Arguments are checked before any helper runs.** All four options and a program are required. A value that starts with `-` is refused, so a name never reaches `security` or `op` as a flag. `--secret` must be a variable name that is not `OP_`-prefixed and not `__proto__` (setting that key on the program's environment does nothing, so the program would start without its secret). The Keychain path comes from the account's home directory, not from `HOME`.
- **`NODE_DEBUG` and `NODE_OPTIONS` stop the launch.** Node's `child_process` debug log prints a child's environment, and `NODE_OPTIONS` can load code or open a debugger in the launcher and in the program. Node reads both at start, so the launcher refuses to go on when either is set. This catches an inherited setting; it is no defence against a process that can set them, which can already preload code.
- It starts the program with the named variable set (replacing any inherited value, such as a literal `secret://`), and with every `OP_`-prefixed variable removed, so the program and its children never inherit the service account token. stdin, stdout and stderr are the program's; the launcher writes nothing to stdout.
- **Signals and exit codes.** `SIGINT` and `SIGTERM` are forwarded to the program. The launcher exits with the program's exit code, or 128 plus the signal number when the program ended by a signal. A signal that arrives before the program starts stops the launch: the program is not started and the launcher exits 128 plus the signal number.
- The secret and the service account token are never in an argument list, a file, a log or the launcher's output. The launcher's only messages are fixed lines on stderr that may name the Keychain item, the Environment, the variable, a step and an exit code, never a value. **No exception text is ever printed**: every error, including a JSON parse error and an unexpected exception, is caught and ends in one of the fixed lines. In Node, a parse error's message quotes the input and an uncaught `SyntaxError` prints the offending text, which for `op`'s output holds every revealed value.

**Fail closed.** A missing or unreadable Keychain item (a locked keychain included), `op` missing, too old or exiting non-zero (refused token, unknown Environment, rate limit), a helper over its time bound, output that does not parse, two entries with the named variable's name, a named variable that is absent or empty, wrong arguments, or `NODE_DEBUG` or `NODE_OPTIONS` set: the launcher writes one fixed line to stderr naming the step, exits non-zero, and does not start the program. It never falls back to an inherited value, a cached copy or a second source, and never retries: each launch runs `op` at most once.

**Request quota.** On individual and Families plans, service accounts share 1,000 requests a day across the whole 1Password account (Teams: 5,000), and each service account may make 1,000 reads an hour. Each launch runs `op` once; how many requests that is has not been measured, so task 5.3 measures it with `op service-account ratelimit`. One Kiro Crew worker session or chat is one start, so normal use stays well below the limit. Because the launcher never retries and never polls, the risk is a client that restarts the bridge in a loop; when the quota runs out, every launcher fails closed until it resets.

**Where it lives and where it runs.** The source is in this repository, at `fork/scripts/agent-secret-launcher.mjs`, with a test. A launcher is security-relevant code and its first user is in this repository, so it gets the same review, CI and history as the bridge; a script only documented in a README would not be tested. It needs only Node, which the bridge already requires, and has no dependency. Kiro Crew runs the launcher and the bridge from the dedicated build checkout the bridge already uses (`~/.local/share/actual-mcp/src`), pinned to a reviewed commit on `development`. It is never run from a working checkout: there an agent could check out an unreviewed branch, and the next unattended start would run that code with both tokens. No agent works in the build checkout; moving it to a new commit is a deliberate step after that commit's review.

**Rotation and revocation.**

- **The API token:** Ken mints a new token for the same `token:` client as the old one (grants are keyed by the client), and replaces the value in the Environment. Kiro Crew is restarted so no bridge still holds the old token. The old token's id is taken from the hosting script's `list`, and only that id is revoked. Then the new token still answers, the old one is refused, and the other entries remain.
- **The service account token:** Ken creates a new service account token (or service account) with the same access, copies it, runs the Keychain helper (below) with the same names, which replaces the item's value (`-U`), and revokes the old one in 1Password. Running programs keep the secret they started with, so nothing breaks mid-session.
- **If the service account token may have leaked:** revoke the service account in 1Password first (every launch then fails closed), then rotate every secret its Environment held, the API token by the steps above.
- **If the Mac is lost:** revoke the service account, then the API token revocation steps of the threat model.

**The Keychain helper.** `security add-generic-password ... -w` with no value prompts through `getpass()`, which keeps only 128 characters, and a service account token is several hundred. So Ken writes the item with `fork/scripts/keychain-put.mjs --service <name> --account <name>`, run from the build checkout:

- It takes the token from the clipboard, never from an argument, a file or a prompt.
- Before sending anything it refuses a token over 3800 characters or with a character outside `A-Za-z0-9+/=_.-`, a name outside `A-Za-z0-9._@-` or starting with `-`, a command line over 4000 bytes, and `NODE_DEBUG` or `NODE_OPTIONS` (the debug log would print the command). `security -i` reads a line into a buffer of about 4,096 bytes and runs what is left as another command.
- It sends `add-generic-password -U` for the login keychain to `/usr/bin/security -i` on stdin, so the token is in no argument list. The item is created by `/usr/bin/security`, so the launcher is expected to read it with no dialog (checked in task 5.3).
- `security -i` exits 0 even when its command fails, so the helper reads the item back and compares it with what it sent.
- Once its arguments are accepted it clears the clipboard, whether it stored the token, refused it or failed, and says so if it cannot. Ken copies the token again to retry. A usage or `NODE_DEBUG`/`NODE_OPTIONS` refusal comes before it touches the clipboard.
- It prints lengths and fixed lines only, never the value.

While the token is on the clipboard, other programs running as Ken, a clipboard history tool and Universal Clipboard can see or keep it; the helper clears only the current clipboard.

**What it does not protect.** The service account token is portable: anyone who has it can read the Environment from any machine until it is revoked. Any process running as Ken can ask `security` for it while the login keychain is unlocked, as any such process can already read Kiro Crew's configuration or a running bridge's environment (threat row 32), or edit the build checkout. The launcher removes the token from the program's environment and keeps the values out of argument lists, files and logs; it does not add a boundary between processes running as Ken. What Ken was shown about this is quoted in "Decisions for Ken" 3.

**Ken's part.** Ken creates the Environment, the service account and its token, the Keychain item and the new API token himself; no value is handed to an agent. His steps follow the instructions standard in `docs/agents/team.md` and are checked by the Checklist Reviewer.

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
3. **Shared launcher and agent service accounts (sc-5960), answered by Ken on 2026-11-29.** In chat he was shown the risk: "One token opens everything in its scope. It still sits in Keychain, where any process running as you can probably read it. If it's stolen, it works from any machine until you revoke it." He was shown the scope: "Include MCP tokens, the staging password and the App Store Connect key. Leave out banking logins, VPS access and anything that approves a production deploy. It can't be given your Private vault anyway." He was also shown the recommendation of a separate Environment for the Paperwork bot. Asked "Should we switch to this, with a separate Environment for Paperwork?", he replied "ok, start the spec update and security review. I'll update the CLI." Only that reply is his; the other exclusions in Decision 14 (the assistant's credential, ADMIN credentials, no vault access) are design rules.

Decision 1 does not block the spec or the staging work. It is asked through the Director before the production deployment.

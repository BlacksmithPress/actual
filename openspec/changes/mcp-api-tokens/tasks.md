# Tasks

## 1. Spec, design and threat model (sc-5757)

- [x] 1.1 Write the proposal, design and spec deltas for `mcp-remote`, `mcp-server` and `production-identities`, the new rows in `openspec/changes/mcp-remote/threat-model.md`, and the note on `mcp-remote` design Decision 5. Verify with `openspec validate mcp-api-tokens --strict`.
- [ ] 1.2 Solution Architect (second agent) and Security Analyst approve; the Product Owner approves intent. Spec text is not changed after approval without a new review.

## 2. API tokens on the hosted entry (sc-5757)

- [x] 2.1 Write failing tests first and run them failing, named after the scenarios of "API tokens come from a token file", "The token file is re-read and holds only digests", "The token file schema is strict", "API tokens fail closed", "An API token acts as the allowed account through its own client", "A token's subject is a provider subject", "Token client ids are their own namespace", "Each token client has its own rate limit" and "An API token sees its own expiry", plus "A token in the query string", "Rotating the signing key leaves API tokens" and "A token call is recorded". The reader takes the expected owner uid as a parameter so non-root CI can test the owner check.
- [x] 2.2 Add the token file reader beside `grants.ts` (one descriptor, the ownership, mode, symlink and directory checks, the strict schema, `ACTUAL_MCP_API_TOKEN_MAX_DAYS`), and route `amcp_` bearers to it in the bearer check in `oauth.ts`/`remote.ts`, yielding the allowed account as subject, the entry's client and `token_id`. Check the bearer against `^amcp_[A-Za-z0-9_-]{43}$` before opening the file and reuse the grants reader's cache. Refuse to start when `ACTUAL_MCP_CLIENT_ID` starts with `token:`, when the allowed account contains `@` with the token file set, or when `ACTUAL_MCP_API_TOKEN_MAX_DAYS` is not a positive integer. Return `token_expires_at` from `get_sync_status` to token callers. Record `token_id` on refusals of expired entries.
- [x] 2.3 Carry `token_id` in the access record and in every audit line (attempt, outcome, refused), with tests named after "An audit line names its API token" and the `production-identities` scenario "An audit line names its identity".
- [x] 2.4 Add the `amcp_` token pattern to the repository's secret-scanning or pre-commit checks, where such a check exists. (This repository has none: the pre-commit hook runs only oxfmt and oxlint, and Semgrep runs with its cloud rules. actual-hosting's gitleaks configuration gained an `amcp_` rule, kenlefeb/actual-hosting#126.)
- [x] 2.5 Update `packages/mcp/README.md` (the variables, the file format, fail-closed behavior) and `packages/mcp/coverage.json` if a handler changes; `yarn check:mcp-coverage`, typecheck, lint and tests pass.

## 3. Hosting: token script, mount and runbook in actual-hosting (sc-5757)

Done in `kenlefeb/actual-hosting`, reviewed there by the Security Analyst; listed here so the story's work is complete.

- [x] 3.1 Add the `mcp-token` script (create, list, revoke) as design "Tasks outside this repository" describes: plaintext printed once, atomic root-owned 0644 writes, the 90-day default under the server ceiling, a warning before a lower ceiling would invalidate the file, with tests. On `production-remote` only Ken runs `create`; agents may run `list` and `revoke`. (kenlefeb/actual-hosting#126)
- [ ] 3.2 Mount the token file's directory (not the file) read-only into the staging instance and set `ACTUAL_MCP_API_TOKENS_FILE`; on staging, create a token, call a read tool, revoke it and see the next call refused without a restart.
- [x] 3.3 Add the runbook, the LOCKDOWN rows and the revocation steps from the threat model, the ceiling warning, and a review check that no digest appears in both instances' files. (kenlefeb/actual-hosting#126)
- [ ] 3.4 Production: the same mount and file, after Ken accepts the design's "Decisions for Ken" 1, under Ken's approval of the production deploy. Ken mints the production token himself.

## 4. actual-mcp-bridge (sc-5775)

- [x] 4.1 Write failing tests first and run them failing, against a loopback hosted entry, named after the scenarios of "The bridge relays to the hosted connector", "The bridge's target and token", "The bridge sends its token only over verified TLS", "The bridge never shows its token", "The bridge follows no redirect", "The bridge waits longer than the hosted entry", "The bridge's errors say whether to retry", "A possibly started write is never retryable" and "The bridge retries only reads".
- [x] 4.2 Add the `actual-mcp-bridge` bin to `packages/mcp` (no `@actual-app/api` import, `node:http`/`node:tls` following no redirect, the timeout, error and retry rules of design Decision 9, using the error format of the sc-5739 change), and its README section with a Kiro Crew example that names a production entry `actual-production-bridge`, keeps the token in Kiro Crew's vault or its user-level 0600 configuration outside any repository or synced folder (never a workspace `.kiro/` inside a repository), and says that any agent running as Ken can read that token.
- [ ] 4.3 Add `actual-production-bridge` to `deniedMcpServers` in `.claude/settings.json` and check a fresh agent session does not list it ("A fresh agent session lists no production tools").
- [ ] 4.4 On staging, with a token from 3.2: list tools and call them through the bridge, time the start, and confirm no budget file is written on the Mac. Typecheck, lint and tests pass.
- [ ] 4.5 Archive this change when its last story merges (see 5.7).

## 5. Kiro Crew's bridge reads its token without a secret:// value (sc-5960)

- [x] 5.1 Specify the first plan: a launcher reading a per-bot 1Password Environment (design Decision 14 as of 2026-11-29). Superseded by 5.3 on 2026-12-01.
- [ ] 5.2 Solution Architect (non-author), Security Analyst and Product Owner approve the agent-secret rewrite (5.3).
- [x] 5.3 Rewrite design Decision 14, "Decisions for Ken" 3, the `production-identities` requirements "Kiro Crew starts the bridge through agent-secret", "What the agent mirror may hold" and "Only Ken puts the API token in the mirror", the change to "One rule for where the credential lives", and threat rows 35 to 41 (and row 10's residual) with the agent mirror revocation steps, for `agent-secret run`. Remove `fork/scripts/agent-secret-launcher.mjs`, `fork/scripts/keychain-put.mjs` and their tests, which nothing uses, and replace the Kiro Crew example in `packages/mcp/README.md`. Verify with `openspec validate mcp-api-tokens --strict`.
- [x] 5.4 Rollout (Ken and the Director, 2026-12-01): a new production API token is saved in its tagged 1Password item and synced to the mirror. The `actual-production-bridge` entry runs `agent-secret run` with the bridge from the build checkout. Evidence: a stdio test with a minimal `PATH` passed `initialize` and an authenticated `get_sync_status`; after Share was turned on and Kiro Crew restarted, Paperwork worker chat sessions listed the tools and read data. A regular Kiro Crew chat was not tested separately (5.5).
- [ ] 5.5 With nobody at the keyboard, a regular Kiro Crew chat and a scheduled Kiro Crew job each list the tools and get an answer from `get_sync_status` through the entry. Check that the build checkout's commit is on `development`: after a fetch, `git -C ~/.local/share/actual-mcp/src merge-base --is-ancestor HEAD origin/development` exits 0.
- [ ] 5.6 Ken runs `python3 /opt/actual-mcp-production/mcp_token.py --file /opt/actual-mcp-production/api-tokens/tokens.json revoke <id>` as root in the Hostinger console, with the old token's id (never the `revoke` paste helper). Then the old token is refused, the new one answers, and the other entries remain.
- [ ] 5.7 Archive this change when its last story merges (fold the deltas into `mcp-remote` or `production-identities` if either is still active, see the proposal's "Archive order"), and file Backlog stories for any open "Decisions for Ken" item (item 4, hand-made SSH key copies). Pinning `agent-secret` to a reviewed copy is already filed as sc-6088.

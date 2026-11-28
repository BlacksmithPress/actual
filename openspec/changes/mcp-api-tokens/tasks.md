# Tasks

## 1. Spec, design and threat model (sc-5757)

- [x] 1.1 Write the proposal, design and spec deltas for `mcp-remote`, `mcp-server` and `production-identities`, the new rows in `openspec/changes/mcp-remote/threat-model.md`, and the note on `mcp-remote` design Decision 5. Verify with `openspec validate mcp-api-tokens --strict`.
- [ ] 1.2 Solution Architect (second agent) and Security Analyst approve; the Product Owner approves intent. Spec text is not changed after approval without a new review.

## 2. API tokens on the hosted entry (sc-5757)

- [ ] 2.1 Write failing tests first and run them failing, named after the scenarios of "API tokens come from a token file", "The token file schema is strict", "API tokens fail closed", "An API token acts as the allowed account through its own client", "Token client ids are their own namespace" and "Each token client has its own rate limit", plus "A token in the query string", "Rotating the signing key leaves API tokens" and "A token call is recorded".
- [ ] 2.2 Add the token file reader beside `grants.ts` (one descriptor, the ownership, mode, symlink and directory checks, the strict schema, `ACTUAL_MCP_API_TOKEN_MAX_DAYS`), and route `amcp_` bearers to it in the bearer check in `oauth.ts`/`remote.ts`, yielding the allowed account as subject, the entry's client and `token_id`. Refuse to start when `ACTUAL_MCP_CLIENT_ID` starts with `token:`.
- [ ] 2.3 Carry `token_id` in the access record and in every audit line (attempt, outcome, refused), with tests named after "An audit line names its API token" and the `production-identities` scenario "An audit line names its identity".
- [ ] 2.4 Update `packages/mcp/README.md` (the variables, the file format, fail-closed behavior) and `packages/mcp/coverage.json` if a handler changes; `yarn check:mcp-coverage`, typecheck, lint and tests pass.

## 3. Hosting: token script, mount and runbook in actual-hosting (sc-5757)

Done in `kenlefeb/actual-hosting`, reviewed there by the Security Analyst; listed here so the story's work is complete.

- [ ] 3.1 Add the `mcp-token` script (create, list, revoke) as design "Tasks outside this repository" describes: plaintext printed once, atomic root-owned 0644 writes, the 90-day default under the server ceiling, with tests.
- [ ] 3.2 Mount the token file's directory read-only into the staging instance and set `ACTUAL_MCP_API_TOKENS_FILE`; on staging, create a token, call a read tool, revoke it and see the next call refused without a restart.
- [ ] 3.3 Add the runbook, the LOCKDOWN rows and the revocation steps from the threat model, and a review check that no digest appears in both instances' files.
- [ ] 3.4 Production: the same mount and file, after Ken's answers to the design's "Decisions for Ken", under Ken's approval of the production deploy.

## 4. actual-mcp-bridge (sc-5775)

- [ ] 4.1 Write failing tests first and run them failing, against a loopback hosted entry, named after the scenarios of "The bridge relays to the hosted connector", "The bridge's target and token", "The bridge never shows its token", "The bridge follows no redirect", "The bridge bounds every call" and "The bridge retries only reads".
- [ ] 4.2 Add the `actual-mcp-bridge` bin to `packages/mcp` (no `@actual-app/api` import, SDK transports, the retry and timeout rules of design Decision 9), and its README section with a Kiro Crew example that names a production entry `actual-production-bridge`.
- [ ] 4.3 Add `actual-production-bridge` to `deniedMcpServers` in `.claude/settings.json` and check a fresh agent session does not list it ("A fresh agent session lists no production tools").
- [ ] 4.4 On staging, with a token from 3.2: list tools and call them through the bridge, time the start, and confirm no budget file is written on the Mac. Typecheck, lint and tests pass.
- [ ] 4.5 Archive this change when its last story merges (fold the deltas into `mcp-remote` or `production-identities` if either is still active, see the proposal's "Archive order"), and file Backlog stories for any open "Decisions for Ken" item.

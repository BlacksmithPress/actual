# Proposal

## Why

Shortcut sc-2004 (Ken, 2026-11-01): once production holds real budgets or customers, nothing may tell the development team apart from Ken's personal AI assistant by luck of what they can reach. Today there is one shared sync-server password that opens every budget; the production login is a Private item, but the staging and tooling credentials live in the "Actual Agents" 1Password Environment, which every development agent reads; and agent sessions in Claude Desktop and Claude Code see the same local MCP entries and claude.ai connectors as Ken's chats (the `actual-production` tools were listed in a Claude Code session on 2026-11-01).

That is acceptable only while production is disposable. This change makes the separation a rule with checks: a server identity for the assistant, one place its credential lives, one path it reaches production by, a log that says who acted, and the order and steps to get there. It gates the production slice of sc-1950 (`mcp-remote`) and any real production MCP install, and is the server-side slice that sc-1555 asked for. Findings and the options weighed are on sc-2004 (Security Analyst 2005, Architect 2006, PO decision 2007).

## What Changes

- **New capability `production-identities`:** production runs Actual in OpenID multi-user mode with password login off; on household `ken`'s server, Ken is the only ADMIN, the assistant is one BASIC user with access to only the budgets Ken shares with it, and development agents have no production user (other households' servers are administered by their leads, see `household-auth0-apps`); a long-lived session token that Ken mints is the assistant's headless credential; every MCP audit line and the sync server's requests carry the acting identity; the order is LOCKDOWN first.
- **`design.md`:** the facts about the sync server this rests on, the credential rule, what each existing password user (browser sign-in, `RESTORE.md`, the LOCKDOWN password steps, the backup tooling) becomes, the account split, and the migration order.
- **Slices A to F** in `tasks.md`, each a future story filed when this merges.

The identity provider, its client registration and the hostname are named configuration here, not decisions: Ken's choice is still open and is needed before slice C's staging rehearsal. Non-goals: a server-enforced read-only grant (a separate Backlog story if Ken wants defense in depth), write tools on production, per-client limits, and giving development agents any production access (break-glass is a planned, Ken-approved step, not a standing path).

## Capabilities

### New Capabilities

- `production-identities`: separate identities, credential store, access path, audit trail and migration for the assistant and the development team on production.

### Modified Capabilities

- `mcp-server`: audit lines gain the acting identity (slice A). The requirement text is edited in the slice that ships it, not here.

**Folded in on 2026-11-15:** `mcp-remote-read-write` (sc-2486) was archived before this change, so its edit to "The assistant reaches production only through the hosted connector" (the connector reads and writes) now lives in this change's spec.

**Folded in on 2026-12-16:** `mcp-api-tokens` (sc-5757, sc-5775, sc-5960) was archived before this change. Its `production-identities` delta now lives in this change's spec: "Only Ken mints production API tokens", "Kiro Crew starts the bridge through agent-secret", "What the agent mirror may hold" and "Only Ken puts the API token in the mirror" are added, and "The assistant reaches production only through the hosted connector", "One rule for where the credential lives", "Every request is attributable to an identity" and "Agent sessions do not carry the assistant's tools" carry its API token and bridge text. To keep each added requirement under OpenSpec's 500-character limit, the folded text was split, with no new scenario: the API token sentences of "One rule for where the credential lives" became "A production API token is not the assistant's credential" (with the scenario "Agents cannot read the production credential") and "Where a production API token's plaintext lives" (with "Where a production API token is"), so "One rule" is back to its earlier text; the sync server log sentence of "Every request is attributable to an identity" became "The sync server logs every request that touches a budget" (with "The access log holds no content" and "An unknown file id is logged"); and the deny rule's limit moved from "Agent sessions do not carry the assistant's tools" to "Denial of the assistant's tools is verified". Sentences moved word for word, except that the API token sentence was split at its colon and "its plaintext" became "A production API token's plaintext".

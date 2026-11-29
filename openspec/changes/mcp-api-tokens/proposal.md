# Proposal

## Why

Ken (2026-11-28) needs the Actual MCP to work reliably from Kiro Crew on his Mac, including scheduled jobs that run with nobody at the keyboard. The hosted connector (`mcp-remote`) offers only interactive OAuth, which needs a sign-in at least every 30 days, and Kiro Crew's script crons can only start stdio servers. Running the stdio entry against production with a minted session token is rejected, because it breaks `production-identities` (PO decision, sc-5757 comment 5784). Dynamic client registration with loopback OAuth is deferred to sc-5766.

Two stories, one change:

- **sc-5757:** revocable per-client API tokens on the hosted connector, scoped by the existing grants file.
- **sc-5775:** `actual-mcp-bridge`, a stdio entry that relays JSON-RPC to the hosted connector with one of those tokens. No budget is downloaded to the Mac.
- **sc-5960:** Kiro Crew worker sessions (the Paperwork bot) pass the bridge a literal `secret://` value, so it exits (sc-5786). On 2026-11-29 Ken agreed to read such secrets from a 1Password Environment through a read-only service account whose token is in one login Keychain item, using a small shared launcher (design Decision 14). The bridge in Kiro Crew is its first and, for now, only user, and does not change; other programs move later under their own stories.

## What Changes

- **`mcp-remote`:** the hosted entry also admits a bearer that matches an entry in a root-owned token file (`ACTUAL_MCP_API_TOKENS_FILE`). The file holds only hashes, is re-read on every call and fails closed. A matching token acts as the one allowed account through its own client id, so the grants file decides what it may do (reads only unless a grant names that client). Token client ids live in their own namespace, so they cannot collide with OAuth client ids, and the allowed account must be a provider subject. `get_sync_status` shows a token caller its expiry. Audit lines and access records carry the token id. The existing per-client rate limit applies to each token client.
  - Modified explicitly: "Authenticated with OAuth" (a second kind of bearer is admitted), "Short-lived, revocable tokens" (API tokens have their own lifetime ceiling and are revoked by deleting their entry), "Access is recorded without data" (token id), and "The allowed production account is not the administrator's" (which credentials an agent may hold). Design Decision 5 of `mcp-remote`, which rejected a static bearer token for the connector, gets a note saying why this one is different.
- **`mcp-server`:** a new `actual-mcp-bridge` entry with its own requirements (https target over verified TLS, token from the environment and never shown, stdout JSON-RPC only, a time bound longer than the hosted entry's, errors in the `category=` `retryable=` format of the sc-5739 change, a possibly started write never retryable, one retry for reads only, no redirects, no budget on disk). "Write audit log" and "The token scope admits, the grant permits" are modified to cover API tokens.
- **`production-identities`:** "One rule for where the credential lives", "Every request is attributable to an identity", "Agent sessions do not carry the assistant's tools" and "The assistant reaches production only through the hosted connector" are modified for API tokens and the bridge entry; "Only Ken mints production API tokens" is added. For sc-5960, "Agent Environment secrets reach a program only through the shared launcher", "The launcher keeps secrets out of sight", "The launcher fails closed", "An agent service account reads only its own Environment" and "The Paperwork bot has its own service account, made by Ken" are added, and "One rule for where the credential lives" also allows the client's agent Environment.
- **`threat-model.md` of `mcp-remote`:** new rows 25 to 40, an API token revocation section and an agent service account revocation section.
- **actual-hosting (listed, not edited here):** a script to create, list and revoke tokens; the compose mount; the runbook and LOCKDOWN rows.

Mobile scope: none. This change has no UI, so it is exempt from the desktop and mobile rule.

Non-goals: dynamic client registration (sc-5766); sending attachments through the bridge (sc-2665, see design Decision 9); a UI for tokens; giving a token any write without an explicit grant.

## Capabilities

### New Capabilities

None. The bridge is an entry of the MCP package, specified in `mcp-server`.

### Modified Capabilities

- `mcp-remote`: API tokens next to OAuth.
- `mcp-server`: the bridge entry; audit and scope rules for API tokens.
- `production-identities`: where API tokens may live, attribution, and agent sessions.

## Archive order

`mcp-remote` and `production-identities` are still active changes, so the requirements this change modifies are not yet in `openspec/specs/`. If either is still active when this change archives, this change's delta for that capability is folded into that change's spec instead, as `mcp-remote-read-write` was folded into `mcp-remote` on 2026-11-15, and noted in its proposal.

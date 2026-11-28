# Proposal

## Why

sc-5858: an API token client (`mcp-api-tokens`) acts as the allowed account, so it shares the OAuth connector's subject. `list_writes` and `write_undo` matched only `subject` and `user_id`, so a token with a write grant could undo the connector's writes and the reverse, past its own grant and blurring attribution.

## What Changes

- Every audit line records `client` (`local` on stdio).
- `list_writes` and `write_undo` also require the line's `client` to be the connection's client. This applies between any two clients, including two OAuth client ids: a connector registered under a new id no longer sees writes logged under the old one.
- Under dynamic client registration the server keeps clients in memory, so each restart gives the connector a new id and its earlier writes drop out of `list_writes` and `write_undo`; the pre-registered client's id is stable.
- Stdio has the one client `local`, so nothing changes there.
- Lines logged before this change have no `client`. They stay with non-token clients; an old line with a `token_id` belongs to nobody.

Mobile scope: none (no UI).

## Capabilities

### Modified Capabilities

- `mcp-server`: "Write audit log", "List my writes" and "Undo a write".

## Archive order

`mcp-api-tokens` also modifies "Write audit log". This change's text includes that change's, so archive `mcp-api-tokens` first.

## Impact

`packages/mcp` only.

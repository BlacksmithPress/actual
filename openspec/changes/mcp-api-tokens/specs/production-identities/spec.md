# Spec Delta

## ADDED Requirements

### Requirement: Only Ken mints production API tokens
Only Ken SHALL create a production API token, in his own terminal, and its plaintext SHALL never pass through an agent's terminal, tool output or transcript. Agents MAY list and revoke production tokens, which only show or remove access.

#### Scenario: An agent tries to mint on production
- **WHEN** an agent session is asked to create a token on `production-remote`
- **THEN** it does not, and hands Ken the step instead

#### Scenario: An agent revokes
- **WHEN** an agent revokes a production token by id
- **THEN** the token is refused on its next call, and no plaintext was shown

### Requirement: Kiro Crew starts the bridge through agent-secret

Kiro Crew's `actual-production-bridge` entry SHALL start the bridge with `agent-secret run`, mapping `ACTUAL_MCP_TOKEN` to the API token's item in Ken's agent mirror, and run the bridge from the build checkout pinned to a reviewed `development` commit. The entry SHALL hold no token or `secret://` value, and the bridge SHALL NOT inherit the mirror's service account token. If the token cannot be read, the bridge SHALL NOT start.

#### Scenario: Kiro Crew's bridge entry uses agent-secret

- **WHEN** Kiro Crew's `actual-production-bridge` entry is listed
- **THEN** its command is `agent-secret` with `run --env ACTUAL_MCP_TOKEN="<item>/password"`, its program is the bridge in the pinned build checkout, and it holds no token or `secret://` value

#### Scenario: Both kinds of Kiro Crew session reach the bridge

- **GIVEN** the entry's Share (gateway routing) is on and Kiro Crew was restarted
- **WHEN** a Paperwork worker session, a regular chat and a scheduled job each use `actual-production-bridge` with nobody at the keyboard
- **THEN** each lists the tools and `get_sync_status` answers

#### Scenario: The bridge inherits no service account token

- **WHEN** `agent-secret run` starts the bridge
- **THEN** the bridge's environment has `ACTUAL_MCP_TOKEN` and no `OP_SERVICE_ACCOUNT_TOKEN`, `OP_CONNECT_HOST` or `OP_CONNECT_TOKEN`

#### Scenario: The token cannot be read

- **WHEN** the item is missing, the mirror cannot be read, the request limit is reached or no service account token is available
- **THEN** `agent-secret` exits with its fixed code, prints no value, and the bridge is not started

### Requirement: What the agent mirror may hold

The agent mirror SHALL be read only through a service account with read-only access to the mirror vault. It SHALL NOT hold a banking credential, VPS or SSH access, anything that can approve or run a production deploy, the assistant's production session token or an ADMIN credential: Ken SHALL leave those untagged, and no agent SHALL ask him to tag one.

#### Scenario: The mirror's reach

- **WHEN** the inventory lists what the mirror's service account can access and what the mirror holds
- **THEN** it finds read access to the mirror vault only, and no banking credential, VPS or SSH access, deploy-approval item, assistant session token or ADMIN credential among the copies

#### Scenario: An agent needs an excluded credential

- **WHEN** an agent's task needs a banking, VPS, SSH or deploy-approval credential
- **THEN** it does not ask Ken to tag it, and reports that the task needs Ken instead

### Requirement: Only Ken puts the API token in the mirror

Only Ken SHALL mint the API token, save it in its tagged item and sync the mirror; no value SHALL be handed to an agent.

#### Scenario: No value is handed to an agent

- **WHEN** the API token is rotated
- **THEN** Ken mints it, saves it in the tagged item and syncs, and no agent sees the value

## MODIFIED Requirements

### Requirement: The assistant reaches production only through the hosted connector
The assistant SHALL reach production only through the hosted connector (the production slice of `mcp-remote`), which reads and writes. The local `actual-production` entry SHALL be removed from Claude Desktop, and no production credential SHALL be left in a local launcher, except a production API token held by an `actual-production-bridge` entry, which still reaches production only through the hosted connector, as its grant allows.

#### Scenario: No local production entry
- **WHEN** a Claude Code session in the repository lists its MCP tools
- **THEN** none is named `actual-production` or reaches a production host

#### Scenario: The bridge goes through the connector
- **GIVEN** an `actual-production-bridge` entry with a production API token
- **WHEN** it makes a call
- **THEN** the call goes to the hosted connector's URL, never to the sync server, and no budget is downloaded


### Requirement: One rule for where the credential lives
The assistant's production credential SHALL have one record and one deployed copy: a 1Password item in a vault named "Ken Assistant" that only Ken's interactive 1Password reads (no service account, no CLI integration, no copy on the Mac's disk or in a keychain), and a root-owned mode 0400 file on the production host mounted into the hosted connector's container. The "Actual Agents" Environment SHALL hold staging credentials only, and no production credential of the assistant or of an ADMIN. A production API token for the hosted connector (`mcp-remote`) is not the assistant's credential: its plaintext SHALL exist only in the secret store of the client it was created for (such as the Kiro Crew vault), that client's user-level configuration file (mode 0600, outside every repository and every cloud-synced or backed-up folder), or an item Ken tags for agents together with its read-only copy in his agent mirror (see "Kiro Crew starts the bridge through agent-secret"), and optionally an item in the "Ken Assistant" vault. It SHALL never be in the "Actual Agents" Environment, a repository, an agent session's settings or transcript, or the server. The rule of no service account applies to the assistant's credential only.

#### Scenario: Agents cannot read the production credential
- **WHEN** a development agent session lists the "Actual Agents" Environment and its own environment
- **THEN** neither holds a production session token, production API token, encryption key, or admin credential

#### Scenario: The host copy is the only deployed one
- **WHEN** the checklist's inventory step lists where the assistant's token exists
- **THEN** it finds the vault item and the container's 0400 file, and no other copy

#### Scenario: Where a production API token is
- **WHEN** the inventory lists a production API token
- **THEN** it finds its plaintext only in the named client's secret store, its 0600 user-level configuration outside any repository or synced folder, or the tagged item and its agent mirror copy (and the vault item if one was made), and only its digest in the production token file

### Requirement: Every request is attributable to an identity
Every MCP audit line (attempt and outcome) and every read of a budget SHALL record the acting identity: the authenticated sync-server user id and, for the hosted entry, the OAuth subject and, when the caller used an API token, its `token_id`. The sync server SHALL log, per request that touches a budget the user id, the file id, the HTTP method, the route, the response status and the time, and never budget content or a token. Both logs SHALL be copied off the host to a place agents and the VPS cannot rewrite, kept at least 90 days.

#### Scenario: An audit line names its identity
- **WHEN** a write tool records an attempt
- **THEN** the line carries the user id and the OAuth subject (or `local` for the stdio entry), and the `token_id` when an API token was used

#### Scenario: The access log holds no content
- **WHEN** the sync server serves a sync request
- **THEN** its log line has the user id, file id, method, route, status and time and nothing from the budget or the token

#### Scenario: An unknown file id is logged
- **WHEN** a request names a valid-looking file id the server does not know
- **THEN** the server answers 400 as it does today (upstream's FIXME; the status is not changed here) and writes one access line with the user id, the file id, the method, the route, status 400 and the time, and nothing else

### Requirement: Agent sessions do not carry the assistant's tools
Development agent sessions SHALL run without Ken's claude.ai connectors and without his local Claude Desktop MCP entries for production. Where Claude Code supports it, agent sessions SHALL deny the Actual connectors by URL pattern, and the local `actual-production` and `actual-production-bridge` entries by name (a bridge configured for production SHALL use that name), with `deniedMcpServers` in the committed project settings, leaving other connectors available. The deny rule only stops an accidental start: any agent or process running as Ken on the Mac can read a configured production API token and use it, which Ken accepts explicitly before a production token is configured.

#### Scenario: A fresh agent session lists no production tools
- **WHEN** a development agent session starts and lists its tools
- **THEN** it lists no production connector, no `actual-production` or `actual-production-bridge` entry

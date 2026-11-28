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
The assistant's production credential SHALL have one record and one deployed copy: a 1Password item in a vault named "Ken Assistant" that only Ken's interactive 1Password reads (no service account, no CLI integration, no copy on the Mac's disk or in a keychain), and a root-owned mode 0400 file on the production host mounted into the hosted connector's container. The "Actual Agents" Environment SHALL hold staging credentials only, and no production credential of the assistant or of an ADMIN. A production API token for the hosted connector (`mcp-remote`) is not the assistant's credential: its plaintext SHALL exist only in the secret store of the client it was created for (such as the Kiro Crew vault) or that client's user-level configuration file (mode 0600, outside every repository and every cloud-synced or backed-up folder), and optionally an item in the "Ken Assistant" vault. It SHALL never be in the "Actual Agents" Environment, a repository, an agent session's settings or transcript, or the server.

#### Scenario: Agents cannot read the production credential
- **WHEN** a development agent session lists the "Actual Agents" Environment and its own environment
- **THEN** neither holds a production session token, production API token, encryption key, or admin credential

#### Scenario: The host copy is the only deployed one
- **WHEN** the checklist's inventory step lists where the assistant's token exists
- **THEN** it finds the vault item and the container's 0400 file, and no other copy

#### Scenario: Where a production API token is
- **WHEN** the inventory lists a production API token
- **THEN** it finds its plaintext only in the named client's secret store or its 0600 user-level configuration outside any repository or synced folder (and the vault item if one was made), and only its digest in the production token file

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

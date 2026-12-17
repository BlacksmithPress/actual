# Spec Delta

## ADDED Requirements

### Requirement: Production signs in only through OpenID
The production sync server SHALL run in OpenID multi-user mode with password login disabled, so that no shared password opens a budget. On household `ken`'s server, Ken SHALL be the only ADMIN and the assistant SHALL be a BASIC user. On that server no other person, agent or service SHALL have a production user, and no account the assistant uses SHALL be an ADMIN. The production password is the one carve-out (see the scenario on the drill).

#### Scenario: The shared password no longer works
- **GIVEN** production is switched to OpenID with password login off
- **WHEN** a client posts the old server password to the login endpoint
- **THEN** the server refuses it and issues no session

#### Scenario: The password is only a drill and break-glass credential
- **WHEN** the restore drill runs
- **THEN** its container listens on loopback only, signs in with the password row, and is destroyed afterwards, and the password stays in Ken's Private item "Actual (Production) login" as the break-glass credential

#### Scenario: The assistant is not an administrator
- **WHEN** the assistant's session lists budgets
- **THEN** it sees only the budgets Ken shared with it, and the admin write routes (creating users, disabling OpenID) refuse it

#### Scenario: Development agents have no production user
- **WHEN** household `ken`'s production user list is reviewed
- **THEN** it holds Ken and the assistant and nobody else

### Requirement: Turning the password off survives reinstalls and ends old sessions
`ACTUAL_ALLOWED_LOGIN_METHODS=openid` and `ACTUAL_OPENID_ENFORCE=true` SHALL be set in production's root-owned compose template, from which every promote and reinstall builds, and not only as one-off settings or in the database. The switch SHALL delete every session whose `auth_method` is `password` and verify that none remain. Both variables SHALL be in the LOCKDOWN inventory and the persistence check.

#### Scenario: A password session from before the switch is refused
- **GIVEN** a session token issued by password login before the switch
- **WHEN** it is used after the switch
- **THEN** the server refuses it, and the `sessions` table holds no row with `auth_method = 'password'`

#### Scenario: A post-switch snapshot stays refused
- **GIVEN** a snapshot made after the switch is restored over production
- **WHEN** the server starts from the template with the two variables set
- **THEN** a password login is refused

#### Scenario: A pre-switch snapshot is restored
- **GIVEN** a snapshot made before the switch (it has only the password method)
- **WHEN** it is restored over production
- **THEN** the restore re-applies the switch (`enable-openid.js` run offline on the volume, and the sessions table in the restored copy deleted) before the server is reachable, and a password login is refused afterwards

#### Scenario: A restore under OpenID
- **GIVEN** a snapshot is restored, before or after the switch
- **WHEN** the restore finishes
- **THEN** every session is deleted and the assistant's token is minted again, so no token revoked since the snapshot works

#### Scenario: A template change is caught
- **WHEN** the persistence check runs and the template lacks either variable
- **THEN** the check fails

### Requirement: The first sign-in on household `ken`'s server is Ken's
The identity provider SHALL be the Auth0 tenant shared with staging, with sign-ups off and no social or enterprise connection enabled, so that no new identity can register. Staging's test users exist in the same tenant, so the production sync server SHALL admit only users in its own user list and SHALL refuse a first sign-in whose subject is not the configured administrator's.

#### Scenario: An unrelated identity cannot claim the server
- **GIVEN** household `ken`'s server has OpenID enabled and no OpenID user
- **WHEN** an identity that is not Ken's finishes the provider's sign-in
- **THEN** the sync server refuses it and creates no user

### Requirement: The first OpenID sign-in on household `ken`'s server is Ken's
On household `ken`'s server, the first OpenID sign-in on a server with no OpenID user SHALL be Ken's, made before the server is reachable by anyone else or while `ACTUAL_OPENID_ENFORCE` is off, because with it on the server asks for no password and gives ADMIN and ownership to the first identity the provider accepts.

#### Scenario: Ken signs in first
- **GIVEN** household `ken`'s server has OpenID enabled and no OpenID user
- **WHEN** Ken finishes the provider's sign-in before the server is reachable by anyone else
- **THEN** he becomes the server's first OpenID user

### Requirement: Household `ken`'s server refuses a first sign-in that is not Ken's
When `ACTUAL_OPENID_ADMIN_SUBJECT` is set, the sync server SHALL accept the first OpenID sign-in on a server with no OpenID user only if the provider's `sub` equals it, and SHALL otherwise refuse it and create no user. Household `ken`'s production server SHALL set it to Ken's `sub`; another household's server sets it to that household's lead's `sub` (`household-auth0-apps`). It needs a provider that returns a `sub`; a plain OAuth2 provider without one cannot use the backstop and is refused.

#### Scenario: The match is on the subject, not the e-mail
- **GIVEN** household `ken`'s setting is Ken's `sub` and Ken's e-mail later changes
- **WHEN** Ken signs in for the first time
- **THEN** he is accepted, because the `sub` is matched and the e-mail is not

#### Scenario: Unset keeps upstream behaviour
- **GIVEN** the setting is unset
- **WHEN** OpenID is enabled and the first identity signs in
- **THEN** it becomes ADMIN as upstream does, and the server logs a warning at enablement

#### Scenario: Later sign-ins are not affected
- **GIVEN** an OpenID user exists
- **WHEN** any listed user signs in
- **THEN** the setting is not consulted

#### Scenario: An empty identity cannot reach the password user
- **GIVEN** the setting is set and the provider returns an empty user name
- **WHEN** the sign-in is finished
- **THEN** the server refuses it, because an empty name would otherwise resolve to the password-method ADMIN

#### Scenario: A mismatched ID token is refused
- **GIVEN** the setting is set and the ID token's `sub` differs from the userinfo `sub`
- **WHEN** the sign-in is finished
- **THEN** the server refuses it

#### Scenario: A first sign-in from another identity is refused
- **GIVEN** household `ken`'s server has OpenID enabled, `ACTUAL_OPENID_ADMIN_SUBJECT` is Ken's `sub` and no OpenID user exists
- **WHEN** an identity with another `sub` finishes the provider's sign-in
- **THEN** the server refuses it, creates no user and issues no session

#### Scenario: Ken's first sign-in still works
- **GIVEN** the same setting on household `ken`'s server
- **WHEN** Ken's identity finishes the provider's sign-in
- **THEN** he becomes ADMIN and owner

### Requirement: The assistant has its own sign-in identity
The assistant's BASIC user SHALL be a dedicated account in the Auth0 tenant, not Ken's, protected by a passkey or authenticator-app two-factor sign-in, with no account recovery through any mailbox agents can read. Its credentials SHALL be kept in the "Ken Assistant" vault and listed in the LOCKDOWN inventory.

#### Scenario: Recovery does not reach agent-readable mail
- **WHEN** the assistant's account recovery options are reviewed
- **THEN** none sends a link or code to Ken's mailbox

### Requirement: Ken's ADMIN identity is as protected as the assistant's
Ken's account in the same tenant SHALL meet the same two-factor and recovery rules, because the first OpenID sign-in on household `ken`'s server becomes ADMIN. Ken's ADMIN credentials, recovery codes and second factor SHALL NOT be stored in the "Actual Agents" 1Password Environment or in any other vault an agent can read.

#### Scenario: Ken's credentials are not in an agent-readable vault
- **WHEN** every vault an agent can read is searched for Ken's ADMIN credentials, recovery codes and second factor
- **THEN** none is found

### Requirement: The assistant sees only the budgets it is given
The assistant's user SHALL have access (an owner or `user_access` row) to exactly the budgets named in the migration checklist, and the budget's end-to-end encryption key SHALL be known only to Ken and the assistant's connector.

#### Scenario: An unshared budget is invisible
- **GIVEN** Ken has two budgets and shares one with the assistant
- **WHEN** the assistant's session lists budgets or syncs the other one
- **THEN** the list omits it and the sync is refused

### Requirement: One rule for where the credential lives
The assistant's production credential SHALL have one record and one deployed copy: a 1Password item in a vault named "Ken Assistant" that only Ken's interactive 1Password reads (no service account, no CLI integration, no copy on the Mac's disk or in a keychain), and a root-owned mode 0400 file on the production host mounted into the hosted connector's container. The "Actual Agents" Environment SHALL hold staging credentials only, and no production credential of the assistant or of an ADMIN.

#### Scenario: The host copy is the only deployed one
- **WHEN** the checklist's inventory step lists where the assistant's token exists
- **THEN** it finds the vault item and the container's 0400 file, and no other copy

### Requirement: A production API token is not the assistant's credential
A production API token for the hosted connector (`mcp-remote`) is not the assistant's credential. It SHALL never be in the "Actual Agents" Environment, a repository, an agent session's settings or transcript, or the server. The rule of no service account applies to the assistant's credential only.

#### Scenario: Agents cannot read the production credential
- **WHEN** a development agent session lists the "Actual Agents" Environment and its own environment
- **THEN** neither holds a production session token, production API token, encryption key, or admin credential

### Requirement: Where a production API token's plaintext lives
A production API token's plaintext SHALL exist only in the secret store of the client it was created for (such as the Kiro Crew vault), that client's user-level configuration file (mode 0600, outside every repository and every cloud-synced or backed-up folder), or an item Ken tags for agents together with its read-only copy in his agent mirror (see "Kiro Crew starts the bridge through agent-secret"), and optionally an item in the "Ken Assistant" vault.

#### Scenario: Where a production API token is
- **WHEN** the inventory lists a production API token
- **THEN** it finds its plaintext only in the named client's secret store, its 0600 user-level configuration outside any repository or synced folder, or the tagged item and its agent mirror copy (and the vault item if one was made), and only its digest in the production token file

### Requirement: Headless sign-in with a long-lived token Ken mints
The assistant's connector SHALL sign in to production with a session token that Ken mints once through the OpenID flow, kept in its 0400 file, and not with a password. The token SHALL end after a stated period set through `token_expiration` for the minting (the server default is `never`), and SHALL be revocable at once by disabling the assistant's user through the admin route, which deletes its sessions. It SHALL be minted only after staging has shown a headless BASIC sign-in with such a token.

#### Scenario: Disabling the user ends the token
- **GIVEN** the connector holds a valid token
- **WHEN** Ken sets the assistant's user to disabled
- **THEN** the next request with that token is refused

#### Scenario: Minting does not change Ken's sessions
- **GIVEN** `token_expiration` is a server-wide setting stored per session at sign-in
- **WHEN** Ken has minted the assistant's token with it set and has unset it
- **THEN** a new ADMIN session gets the default lifetime and the assistant's token keeps its own end date

#### Scenario: Staging proves the sign-in first
- **WHEN** the production switch is proposed
- **THEN** the staging rehearsal's record shows a headless BASIC sign-in with a minted token and a refused password login

### Requirement: The assistant reaches production only through the hosted connector
The assistant SHALL reach production only through the hosted connector (the production slice of `mcp-remote`), which reads and writes. The local `actual-production` entry SHALL be removed from Claude Desktop, and no production credential SHALL be left in a local launcher, except a production API token held by an `actual-production-bridge` entry, which still reaches production only through the hosted connector, as its grant allows.

#### Scenario: No local production entry
- **WHEN** a Claude Code session in the repository lists its MCP tools
- **THEN** none is named `actual-production` or reaches a production host

#### Scenario: The bridge goes through the connector
- **GIVEN** an `actual-production-bridge` entry with a production API token
- **WHEN** it makes a call
- **THEN** the call goes to the hosted connector's URL, never to the sync server, and no budget is downloaded

### Requirement: Development agents stay on staging
Development agents SHALL work against staging and synthetic data only. Production data needed to reproduce a defect SHALL come from a restored backup copy on a throwaway staging instance with Ken's approval, never from a production sign-in. Read-only for development agents on production is not promised, because the server has no read-only grant.

#### Scenario: A defect needs production data
- **WHEN** a defect cannot be reproduced on synthetic data
- **THEN** the checklist's break-glass step restores a backup to a throwaway staging instance and Ken approves it first

#### Scenario: The break-glass copy is destroyed
- **WHEN** the defect is resolved
- **THEN** the checklist's last step destroys the restored copy and Ken checks it off

### Requirement: Agent sessions do not carry the assistant's tools
Development agent sessions SHALL run without Ken's claude.ai connectors and without his local Claude Desktop MCP entries for production. Where Claude Code supports it, agent sessions SHALL deny the Actual connectors by URL pattern, and the local `actual-production` and `actual-production-bridge` entries by name (a bridge configured for production SHALL use that name), with `deniedMcpServers` in the committed project settings, leaving other connectors available.

#### Scenario: A fresh agent session lists no production tools
- **WHEN** a development agent session starts and lists its tools
- **THEN** it lists no production connector, no `actual-production` or `actual-production-bridge` entry

### Requirement: Denial of the assistant's tools is verified
Whether denying the connectors is enough SHALL be verified by listing a fresh agent session's tools. If it is not enough, agents SHALL run under a separate Anthropic account or seat. The deny rule only stops an accidental start: any agent or process running as Ken on the Mac can read a configured production API token and use it, which Ken accepts explicitly before a production token is configured.

#### Scenario: The denial is not enough
- **GIVEN** a fresh agent session lists a production connector despite the denial
- **WHEN** the check is made
- **THEN** agents run under a separate Anthropic account or seat

### Requirement: Every request is attributable to an identity
Every MCP audit line (attempt and outcome) and every read of a budget SHALL record the acting identity: the authenticated sync-server user id and, for the hosted entry, the OAuth subject and, when the caller used an API token, its `token_id`. Both logs SHALL be copied off the host to a place agents and the VPS cannot rewrite, kept at least 90 days.

#### Scenario: An audit line names its identity
- **WHEN** a write tool records an attempt
- **THEN** the line carries the user id and the OAuth subject (or `local` for the stdio entry), and the `token_id` when an API token was used

### Requirement: The sync server logs every request that touches a budget
The sync server SHALL log, per request that touches a budget the user id, the file id, the HTTP method, the route, the response status and the time, and never budget content or a token.

#### Scenario: The access log holds no content
- **WHEN** the sync server serves a sync request
- **THEN** its log line has the user id, file id, method, route, status and time and nothing from the budget or the token

#### Scenario: An unknown file id is logged
- **WHEN** a request names a valid-looking file id the server does not know
- **THEN** the server answers 400 as it does today (upstream's FIXME; the status is not changed here) and writes one access line with the user id, the file id, the method, the route, status 400 and the time, and nothing else

### Requirement: LOCKDOWN comes first
No vault separation SHALL be counted as real separation, and no production credential SHALL be minted or installed, until the LOCKDOWN checklist has removed agents' root on the VPS (sc-563), because root can read the host's 0400 file and the sync server's volume.

#### Scenario: The ordering is enforced by the checklist
- **WHEN** Ken's production-switch checklist is reviewed
- **THEN** its first step confirms LOCKDOWN is done, and a later step is blocked until it is

### Requirement: Switching does not break backup and restore
The switch SHALL list every use of the production password and what replaces it, and SHALL leave the nightly backup and the Mac mini pull unchanged (SSH forced command and age key, no login). A restore onto production SHALL, before the server is reachable, delete the sessions table in the restored copy and run `enable-openid.js` offline; that step is to be scripted, not left as prose.

#### Scenario: Every password use is listed
- **WHEN** the design's table of password uses is reviewed
- **THEN** it names the drill, the snapshot restore, LOCKDOWN, the backup tooling, the promote health check, the staging scripts and the MCP entries, each with what replaces the password or why it is unchanged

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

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

### Requirement: Agent Environment secrets reach a program only through the shared launcher

A program on Ken's Mac that takes a secret from an agent 1Password Environment SHALL be started by the shared launcher, which reads a service account token from one named login Keychain item, reads one named variable from one named Environment with it, and starts the program with that variable set. Today that is only `actual-mcp-bridge` in Kiro Crew's `actual-production-bridge` entry. The same launcher SHALL start any program with any named variable, given only its arguments.

#### Scenario: Kiro Crew's bridge entry uses the launcher

- **WHEN** Kiro Crew's `actual-production-bridge` entry is listed
- **THEN** its command is the launcher, run from the pinned build checkout, and its configuration holds no token or `secret://` value

#### Scenario: The launcher starts the program with the named secret

- **GIVEN** a Keychain item holding a service account token and an Environment holding the named variable and another one
- **WHEN** the launcher is started with that item, Environment and variable, and a program
- **THEN** the program runs with the named variable set to the Environment's value, without the other variable, and with the launcher's caller's stdin, stdout and stderr

#### Scenario: The named secret replaces an inherited value

- **GIVEN** the caller's environment sets the named variable to a literal `secret://` value
- **WHEN** the launcher starts the program
- **THEN** the program sees the Environment's value

#### Scenario: Another program, another secret

- **WHEN** the launcher is started with another Keychain item, Environment, variable and program
- **THEN** that program runs with that variable, and the launcher was not edited

#### Scenario: The program exits

- **WHEN** the program exits with a code
- **THEN** the launcher exits with the same code

#### Scenario: The program ends by a signal

- **WHEN** the launcher receives `SIGTERM` or `SIGINT` while the program runs, and the program ends by that signal
- **THEN** the signal was passed to the program, and the launcher exits with 128 plus the signal number

#### Scenario: A signal before the program starts

- **WHEN** the launcher receives `SIGTERM` or `SIGINT` before the program has started
- **THEN** the program is not started, and the launcher exits with 128 plus the signal number

### Requirement: The launcher keeps secrets out of sight

The secret and the service account token SHALL never appear in an argument list, a client configuration, a file, a log or the launcher's output, and the launcher SHALL write nothing to stdout. The program SHALL NOT inherit any `OP_`-prefixed variable or any other variable of the Environment. The Keychain and 1Password helpers SHALL get an allowlisted environment with no inherited `OP_` variable, and their stdout and stderr SHALL always be piped, never passed through.

#### Scenario: No secret in arguments or output

- **WHEN** the launcher runs, successfully or not
- **THEN** neither the secret nor the service account token appears in any process's argument list, in the launcher's stdout or stderr, or in a file it writes

#### Scenario: The program inherits no service account token

- **GIVEN** the caller's environment sets `OP_SERVICE_ACCOUNT_TOKEN`
- **WHEN** the launcher starts the program
- **THEN** the program's environment has no `OP_`-prefixed variable

#### Scenario: The helpers ignore inherited 1Password settings

- **GIVEN** the caller's environment sets `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` and `OP_DEBUG`
- **WHEN** the launcher runs the 1Password CLI and the Keychain command
- **THEN** neither sees any of them, the CLI sees only the service account token from the Keychain item, and nothing either writes reaches the launcher's stdout or stderr

### Requirement: The launcher fails closed

The launcher SHALL NOT start the program when the Keychain item is missing or unreadable, when the 1Password CLI is missing or fails, when a helper exceeds its time bound, when the output does not parse or names the variable twice, when the variable is absent or empty, when an argument is wrong, or when `NODE_DEBUG` or `NODE_OPTIONS` is set. It SHALL write one fixed stderr line naming the failed step, never a value or exception text, exit non-zero, and use no fallback or retry.

#### Scenario: Missing Keychain item

- **WHEN** the named Keychain item does not exist
- **THEN** the launcher says the Keychain item could not be read, exits non-zero, and the program is not started

#### Scenario: The 1Password CLI is missing

- **WHEN** no `op` command can be run
- **THEN** the launcher says the 1Password CLI could not be run, exits non-zero, and the program is not started

#### Scenario: Refused service account

- **WHEN** the 1Password CLI exits non-zero
- **THEN** the launcher says the Environment could not be read and gives the exit code, exits non-zero, the program is not started, and the CLI was run once

#### Scenario: A helper hangs

- **WHEN** the Keychain command or the 1Password CLI has not finished within its time bound
- **THEN** the launcher stops it, says which step timed out, exits non-zero, and the program is not started

#### Scenario: Output that does not parse

- **GIVEN** the 1Password CLI prints malformed JSON containing a sentinel value
- **WHEN** the launcher runs
- **THEN** it says the output could not be read, the sentinel appears nowhere in its stderr or stdout, it exits non-zero, and the program is not started

#### Scenario: Two entries with one name

- **WHEN** the 1Password CLI's output has two entries with the named variable's name
- **THEN** the launcher says the output could not be read, exits non-zero, and the program is not started

#### Scenario: Wrong arguments

- **WHEN** an option or the program is missing, a value starts with `-`, or the variable is not a variable name, starts with `OP_` or is `__proto__`
- **THEN** the launcher prints its usage line, exits non-zero, runs neither helper, and does not start the program

#### Scenario: Node debugging or options are set

- **WHEN** the launcher is started with `NODE_DEBUG` or `NODE_OPTIONS` set
- **THEN** it says which to unset, exits non-zero, runs neither helper, and does not start the program

#### Scenario: Missing secret

- **WHEN** the Environment has no variable of that name, or it is empty
- **THEN** the launcher names the missing variable, exits non-zero, and the program is not started, even if the caller's environment set that variable

### Requirement: The Keychain helper stores the service account token whole

The service account token SHALL be written to its Keychain item by the fork's helper, which reads it from the clipboard, sends it only on the standard input of `security -i`, reads the item back and compares. Once its arguments are accepted it SHALL clear the clipboard, also when it refuses or fails. It SHALL send nothing when the token is over 3800 characters or has a character outside `A-Za-z0-9+/=_.-`, and SHALL print lengths and fixed lines only, never the value.

#### Scenario: A long token is stored whole

- **WHEN** the clipboard holds a token of up to 3800 accepted characters and the helper is run with a service and account
- **THEN** the item holds the whole token, replacing any earlier value, the token is in no argument list or output, the clipboard is cleared, and the helper prints both lengths

#### Scenario: A token the helper cannot send whole is refused

- **WHEN** the clipboard is empty, holds more than 3800 characters or a character outside the accepted ones, or the command line would be over 4000 bytes
- **THEN** the helper says nothing was stored, exits non-zero, runs no Keychain command, clears the clipboard, and prints no value

#### Scenario: The stored value differs from the clipboard

- **WHEN** reading the item back does not give the token that was sent
- **THEN** the helper reports failure, exits non-zero, clears the clipboard, and prints no value

#### Scenario: The clipboard cannot be read

- **WHEN** the clipboard cannot be read
- **THEN** the helper reports failure, exits non-zero, runs no Keychain command, and clears the clipboard

#### Scenario: The clipboard cannot be cleared

- **WHEN** clearing the clipboard fails
- **THEN** the helper says so, exits non-zero, and prints no value

#### Scenario: The helper takes only names as arguments

- **WHEN** the service or the account is missing, a name starts with `-` or has a character outside `A-Za-z0-9._@-`, or any other argument is given
- **THEN** the helper prints its usage line, exits non-zero, and reads neither the clipboard nor the Keychain

#### Scenario: Node debugging or options are set, for the Keychain helper

- **WHEN** the helper is started with `NODE_DEBUG` or `NODE_OPTIONS` set
- **THEN** it says which to unset, exits non-zero, and reads neither the clipboard nor the Keychain

### Requirement: An agent service account reads only its own Environment

Each agent service account SHALL have read-only access to exactly one 1Password Environment, no vault and no permission to create vaults. That Environment SHALL hold only what its programs need, and never a banking credential, VPS or SSH access, a Private-vault item, the assistant's production credential, an ADMIN credential, or anything that can approve or run a production deploy.

#### Scenario: The Paperwork service account's reach

- **WHEN** the inventory lists what the Paperwork bot's service account can access
- **THEN** it finds read access to its own Environment only, and that Environment holds no banking, VPS, Private-vault, ADMIN or deploy-approval secret

#### Scenario: A leaked service account token is revoked

- **WHEN** Ken revokes the service account in 1Password
- **THEN** the next launch fails closed, and the secrets its Environment held are rotated

### Requirement: The Paperwork bot has its own service account, made by Ken

The Paperwork bot SHALL have its own Environment and service account, separate from the "Actual Agents" Environment; Kiro Crew's regular chats use the same one, because they share its single server entry. Only Ken SHALL create service accounts, their tokens, their Keychain items and the Environments' values, and no value SHALL be handed to an agent.

#### Scenario: Both kinds of Kiro Crew session use the launcher

- **WHEN** a Paperwork worker session and a regular chat each start `actual-production-bridge` with nobody at the keyboard
- **THEN** both start it through the launcher with the Paperwork bot's service account, and `get_sync_status` answers

#### Scenario: No value is handed to an agent

- **WHEN** an agent prepares Ken's setup steps
- **THEN** the steps have Ken enter the service account token and the API token himself, the Keychain item written by the helper from his clipboard rather than typed on a command line or at a prompt, and no value reaches the agent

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
The assistant's production credential SHALL have one record and one deployed copy: a 1Password item in a vault named "Ken Assistant" that only Ken's interactive 1Password reads (no service account, no CLI integration, no copy on the Mac's disk or in a keychain), and a root-owned mode 0400 file on the production host mounted into the hosted connector's container. The "Actual Agents" Environment SHALL hold staging credentials only, and no production credential of the assistant or of an ADMIN. A production API token for the hosted connector (`mcp-remote`) is not the assistant's credential: its plaintext SHALL exist only in the secret store of the client it was created for (such as the Kiro Crew vault), that client's user-level configuration file (mode 0600, outside every repository and every cloud-synced or backed-up folder), or a 1Password Environment read only by that client's read-only agent service account (see "Agent Environment secrets reach a program only through the shared launcher"), and optionally an item in the "Ken Assistant" vault. It SHALL never be in the "Actual Agents" Environment, a repository, an agent session's settings or transcript, or the server. The rule of no service account applies to the assistant's credential only.

#### Scenario: Agents cannot read the production credential
- **WHEN** a development agent session lists the "Actual Agents" Environment and its own environment
- **THEN** neither holds a production session token, production API token, encryption key, or admin credential

#### Scenario: The host copy is the only deployed one
- **WHEN** the checklist's inventory step lists where the assistant's token exists
- **THEN** it finds the vault item and the container's 0400 file, and no other copy

#### Scenario: Where a production API token is
- **WHEN** the inventory lists a production API token
- **THEN** it finds its plaintext only in the named client's secret store, its 0600 user-level configuration outside any repository or synced folder, or that client's agent Environment (and the vault item if one was made), and only its digest in the production token file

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

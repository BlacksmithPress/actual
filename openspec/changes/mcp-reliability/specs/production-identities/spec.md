# production-identities

## ADDED Requirements

### Requirement: The stdio MCP server never serves production with an administrator's token
On a `production` host the stdio MCP entry SHALL sign in only with a session token file, refusing a password at start. It SHALL validate the token against the sync server before it signs in or loads the budget, and SHALL serve only when the token's user holds exactly the BASIC permission. Any other answer, or a rejected token, SHALL end it with fixed text that does not name the token. While the server cannot be reached it SHALL serve no budget data and try again.

#### Scenario: An administrator's token
- **GIVEN** the stdio entry names a production host and the token belongs to an ADMIN user
- **WHEN** it starts
- **THEN** it exits with a fixed error, having loaded and served nothing

#### Scenario: A password on production
- **WHEN** the stdio entry starts against a production host with `ACTUAL_PASSWORD`
- **THEN** it exits with a fixed error before it contacts the server

#### Scenario: The server cannot be reached
- **GIVEN** the production sync server is unreachable
- **WHEN** a client calls a read tool
- **THEN** it fails with `category=unreachable` and no budget data, and the check runs again later

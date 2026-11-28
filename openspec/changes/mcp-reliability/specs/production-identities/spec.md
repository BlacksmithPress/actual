# production-identities

## ADDED Requirements

### Requirement: The stdio MCP server never serves production with an administrator's token
This is a refusal rule only: it permits no stdio production entry or production credential beyond what this capability otherwise allows, and `ACTUAL_MCP_ALLOW_PRODUCTION=1` is still required. On a `production` host stdio SHALL refuse a password and, before signing in, require a session token whose user is exactly BASIC. Any other answer SHALL end it with fixed text not naming the token. While the server is unreachable it SHALL serve no budget data and retry.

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

# api-fork-handlers

## ADDED Requirements

### Requirement: Attach a document through the API
`@actual-app/api` SHALL export `addTransactionAttachment`, calling `transaction-attachment-add` with the arguments unchanged and returning its result, an `error` code included. In a read-only session the engine's add handlers, single and batch, SHALL upload nothing, record nothing and return an error.

#### Scenario: A script attaches a receipt
- **GIVEN** a loaded budget that syncs with a sync server
- **WHEN** a script calls `addTransactionAttachment` with a transaction id, a name and a PDF's bytes
- **THEN** it gets the new attachment's row, and the server holds the document

#### Scenario: A read-only session
- **GIVEN** a budget loaded with `init({ readOnly: true })`
- **WHEN** a script calls `addTransactionAttachment`
- **THEN** it gets an error, and the server received no upload

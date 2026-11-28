# transaction-attachments

## ADDED Requirements

### Requirement: Attach a document over MCP
The MCP server SHALL attach a document to a transaction through `write_attach_document` by the app's own attach: the same accepted types and size limit, quota, need for a sync server, encryption with the budget key, upload before the record, and split-parent ownership. A document attached this way SHALL be indistinguishable from one attached in the app, and SHALL show, open and be removable on desktop and phone as any other. A refusal SHALL say why and SHALL attach nothing.

#### Scenario: Attached by an assistant, opened in the app
- **GIVEN** a budget with an encryption key
- **WHEN** an agent attaches a PDF with `write_attach_document` and desktop and phone sync
- **THEN** both show the paperclip and open the same bytes, and the blob on the server is not the PDF's bytes

#### Scenario: A split line
- **WHEN** an agent attaches a JPEG to one line of a split
- **THEN** it is attached to the parent, and the result's `transaction_id` is the parent's

#### Scenario: Refused content
- **WHEN** an agent attaches a HEIC image, a text file named `receipt.pdf`, or an 11 MB PDF with the default limits
- **THEN** the call fails with the reason, and nothing is uploaded or recorded

#### Scenario: Storage full
- **GIVEN** a budget at its document quota
- **WHEN** an agent attaches a document
- **THEN** the call fails saying the budget's document storage is full, and nothing is attached

### Requirement: Attaching the same content again over MCP
When the owning transaction already has a live attachment with identical content, the tool SHALL succeed with that attachment's id, say it was already attached, and upload and record nothing.

#### Scenario: The same call twice
- **WHEN** an agent attaches a PDF to a transaction and makes the same call again
- **THEN** the second answers with the first `attachment_id` and `already_attached` true, and the transaction has one attachment

#### Scenario: Same content, another name
- **WHEN** an agent attaches the same bytes under another name, or to a split line whose parent already has them
- **THEN** it gets the existing `attachment_id`, and nothing is uploaded

#### Scenario: Retry after an unknown outcome
- **GIVEN** an attach that was answered "outcome unknown" and finished later
- **WHEN** the agent calls again
- **THEN** the transaction still has one attachment

#### Scenario: Already attached in the app
- **GIVEN** a PDF attached in the app on another device and synced to the server
- **WHEN** an agent attaches the same bytes
- **THEN** it gets that attachment's id and nothing new is attached

#### Scenario: Removed, or different
- **WHEN** the only identical attachment was removed, or the new file differs
- **THEN** the file is attached

## MODIFIED Requirements

### Requirement: Attachment metadata over MCP
The MCP server SHALL offer a read-only tool, `list_transaction_attachments`, that takes a transaction id and returns that transaction's attachments: id, name, type, size and created time. It SHALL NOT return a document's content, hash or encryption data, SHALL NOT attach, open or remove a document, and SHALL refuse an empty id. A line of a split SHALL give its parent's attachments, with the parent's id as `transaction_id`. No MCP tool SHALL return a document's content; attaching is "Attach a document over MCP".

#### Scenario: List a transaction's attachments
- **GIVEN** a transaction with a 200 KB PDF attached
- **WHEN** an agent calls `list_transaction_attachments` with the transaction's id
- **THEN** it gets one entry with the file's name, type, size and created time, and no document content

#### Scenario: No attachments
- **WHEN** an agent lists a transaction that has none, or whose attachments were removed
- **THEN** it gets an empty list

#### Scenario: Invalid input
- **WHEN** an agent calls the tool with an empty transaction id
- **THEN** the tool refuses and returns nothing

#### Scenario: Split line
- **GIVEN** a split transaction with a PDF attached to its parent
- **WHEN** an agent lists the attachments of one of its split lines
- **THEN** it gets the parent's PDF, with the parent's id as `transaction_id`

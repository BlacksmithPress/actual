# Tasks

**Tests first:** for every task, write the tests named after the scenarios, run them failing, then write the code. Say in the PR which tests failed first.

## 1. API and the tool

- [ ] 1.1 `addTransactionAttachment` in `packages/api/methods.ts` and the read-only refusal in the shared `uploadAttachment` (single and batch). Tests first, against a real sync server: encrypted and unencrypted budgets (the stored blob equals what the app stores and opens to the same bytes), a split line, read-only uploads nothing. Confirm an `@actual-app/api` session has the server address and token the handler needs.
- [ ] 1.2 The file reader (allowlist, `realpath`, descriptor checks, size, type) and its settings. Tests first: every path scenario, including a symlink out, a hard link, `..`, a sibling with the directory's prefix, a FIFO, a directory and one refusal text for all of them; start failures for an unopenable folder and for the home directory in another case.
- [ ] 1.3 `write_attach_document`, `NOT_UNDOABLE`, the audit lines and `coverage.json` (`transaction-attachment-add` and `addTransactionAttachment` to the tool). Tests first: inputs (a name with U+202E), every repeat scenario, refusals with no write and no audit line, engine refusals and throws, annotations, no error or log holding content or a path.
- [ ] 1.4 The stdio read buffer. Test first: a spawned `--writes` process takes a 10 MB base64 call.

## 2. Hosted entry

- [ ] 2.1 `remote.ts` body cap, grant check, single-call rule, per-client and total limits, body deadline, and 408/413/429 that reach a client still sending. Tests first: each scenario of "Large requests are admitted only to attach" and "Large requests are bounded", and `path` refused without any file read.

## 3. Bridge (needs sc-5775, PR #529, merged)

- [ ] 3.1 Substitution, local refusals (batch included), the bounded read, the 408/413/429 mapping and the 120-second wait. Tests first against a loopback hosted entry, including a 429 sent mid-upload that reaches the client as `category=refused retryable=true`.

## 4. Finish

- [ ] 4.1 `README.md`: the tool, the settings; "Which folder to use" from the design in plain words (`/Users/<you>/Receipts`, copy files in, none of the protected or synced folders); the same size limit on bridge and hosted entry; that agents use `path`.
- [ ] 4.2 `yarn check:mcp-coverage`, lint, typecheck, tests; release note.
- [ ] 4.3 On staging: attach a PDF by path through the bridge and a 10 MB file to the hosted entry (within the time bound, container memory healthy); open both on desktop and phone. With the limit set to 25, two clients attach 25 MB at once and the container stays within memory.

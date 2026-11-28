# Tasks

**Tests first:** for every task, write the tests named after the scenarios, run them failing, then write the code. Say in the PR which tests failed first.

## 1. API and the tool

- [ ] 1.1 `addTransactionAttachment` in `packages/api/methods.ts` and the read-only refusal in the handler. Tests first, against a real sync server: encrypted and unencrypted budgets (the stored blob equals what the app stores and opens to the same bytes), a split line, read-only uploads nothing. Confirm an `@actual-app/api` session has the server address and token the handler needs.
- [ ] 1.2 The file reader (allowlist, `realpath`, descriptor checks, size, type) and its settings. Tests first: every path scenario, including a symlink out, `..`, a sibling with the directory's prefix, a FIFO, a directory, and one refusal text for all of them.
- [ ] 1.3 `write_attach_document`, `NOT_UNDOABLE`, the audit lines and `coverage.json` (`transaction-attachment-add` and `addTransactionAttachment` to the tool). Tests first: inputs, refusals with no write and no audit line, engine refusals, annotations, no error or log holding content or a path.
- [ ] 1.4 The stdio read buffer. Test first: a spawned `--writes` process takes a 10 MB base64 call.

## 2. Hosted entry

- [ ] 2.1 `remote.ts` body cap, grant check, single-call rule, concurrency limit and 413. Tests first: each scenario of "Large requests are admitted only to attach", and `path` refused without any file read.

## 3. Bridge (needs sc-5775 merged)

- [ ] 3.1 Substitution, local refusals, stdin buffer and the 120-second wait. Tests first against a loopback hosted entry.

## 4. Finish

- [ ] 4.1 `README.md`: the tool, the three settings, a dedicated receipts folder, and that agents use `path`.
- [ ] 4.2 `yarn check:mcp-coverage`, lint, typecheck, tests; release note.
- [ ] 4.3 On staging: attach a PDF by path through the bridge and a 10 MB file to the hosted entry (within the time bound, container memory healthy); open both on desktop and phone.

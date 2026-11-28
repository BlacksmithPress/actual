# Tasks

**Tests first:** for every task, write the tests, see them fail, then write the code. Say in the PR which tests failed first.

## 1. MCP reliability (sc-5739)

- [ ] 1.1 Time bound: `ACTUAL_MCP_TOOL_TIMEOUT_SECONDS` on both configs; the wrapper in `server.ts` races each call. Failing tests first: default 30; 0, 31 and text stop the start; a never-resolving read returns `category=timeout retryable=true`; its late rejection reaches stderr only and does not crash.
- [ ] 1.2 Timed-out writes (`server.ts`, `tools/write/shared.ts`, `write-lock.ts`). Failing tests first: deadline before the attempt line gives "nothing changed", retryable, and no attempt line or engine call ever follows; deadline after it gives unknown outcome, not retryable, with the `write_id`, and the outcome line appears when the call settles; a following write is refused retryable while the first runs and succeeds after; every `write_` tool goes through the check.
- [ ] 1.3 Categories. Failing tests first: one per row of design D5, an unclassified error, and no secret or URL in any error text. Confirm the engine's reasons with a stopped server and a revoked token.
- [ ] 1.4 Sync (`sync.ts`): the stdio schedule with the short retry delays (the hosted schedule is unchanged); `loaded` in `get_sync_status`; the tool registered by `createServer` for both entries; a hung attempt recorded as failed. Failing tests first, including failure then success with no restart, and a read while a sync is held open.
- [ ] 1.5 Loading (`index.ts`, `connection.ts`, `server.ts`): connect first, load on `initialized`, "loading" answers, retry, identity at call time. Failing tests first, spawning the built process (shares ground with sc-1621): `initialize` under 2 s against a server that never answers; "loading" before the load; recovery once the server is back; a wrong password stays up with `refused`; stdout carries only MCP messages.
- [ ] 1.6 stdio production guard (`config.ts`, `production-guard.ts`, loader). Failing tests first: ADMIN exits, serving nothing; non-BASIC and rejected tokens exit; unreachable serves nothing and retries; a password on production is refused at start; local and staging are unchanged; the hosted entry's tests still pass.
- [ ] 1.7 `README.md` (settings, error text, loading, production on stdio); `yarn check:mcp-coverage`, lint, typecheck and `@actual-app/mcp` tests pass.

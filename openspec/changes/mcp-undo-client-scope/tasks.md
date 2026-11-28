# Tasks

## 1. Scope writes to their client (sc-5858)

- [x] 1.1 Write failing tests first: a token client and the connector neither list nor undo each other's writes, and lines without `client`.
- [x] 1.2 Record `client` on audit lines, match it in `list_writes` and `write_undo`, and update the README.
- [ ] 1.3 Solution Architect approves and the Product Owner approves intent.
- [ ] 1.4 Archive this change when sc-5858 is done.

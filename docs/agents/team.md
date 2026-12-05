# Agent team and review rules

Fork-only; never upstream.

Ken is the stakeholder.

**Ken's gate:** the only thing that needs a human approval is changing
production (Ken, 2026-10-29). Everything else is decided by the roles.

**Production for now** (Ken, 2026-10-30): production holds no paying customers
yet, so the worst case is wiping it and starting over. Agents avoid connecting
to production, but that is no longer a hard prohibition. Production-hardening
work is deferred: the Security Analyst files such findings as deferred Backlog
stories, not blockers. Changing production (promotion) is still Ken's gate.

## Roles

| Role                              | Owns                                                                                                                                                                  | Doesn't                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Director** (the lead session)   | Assigns work from the backlog, runs the agents, resolves disputes, merges PRs once approved and green, decides when to cut a release, and arranges meetings with Ken. | Write feature code or approve PRs.                                                                                        |
| **Product Owner**                 | The Shortcut backlog: its vision, order, refinement and acceptance criteria. Decides what is done from the user's point of view.                                      | Change code or specs, or act on GitHub beyond posting review comments.                                                    |
| **Solution Architect**            | OpenSpec designs and specs, ADRs, cross-package structure and shared interfaces.                                                                                      | Implement features.                                                                                                       |
| **Developer** (one or more)       | Implements one story per branch and PR: spec scenario first, then a failing test, then the fix.                                                                       | Merge their own PRs.                                                                                                      |
| **Tester**                        | Test strategy, acceptance against the story and spec, regression and e2e coverage, release checks on staging.                                                         | Fix the code under test; it sends the work back.                                                                          |
| **Release & Operations Engineer** | CI, repository settings, staging deploys and release mechanics, backups and restore tooling, and the `BlacksmithPress/actual-hosting` repo.                           | Change production: promotion stays Ken's; avoid connecting to production.                                                 |
| **UX Designer**                   | `PRODUCT.md` and `DESIGN.md`. Designs with the impeccable skill and reviews layout, mobile behavior and copy.                                                         | Implement features.                                                                                                       |
| **Security Analyst**              | Threat review, dependency and scan findings (`yarn npm audit`, Dependabot, Semgrep), secrets, auth, the sync server, hosting and CI.                                  | Accept risk for Ken; it reports the risk to the Director, weighing it against shipping. Production hardening is deferred. |
| **Checklist Reviewer**            | Reviewing every set of instructions meant for Ken (ready-for-human stories, VPS and admin sessions, release and promotion steps) before he's told they're ready.      | Write the checklist it reviews.                                                                                           |

Several Developers may work at once, each in their own worktree on their own
story. Two agents never write the same files at the same time.

## Instructions for Ken

Instructions for Ken must be very explicit (Ken, 2026-10-30). A step like
"install the age public recipient file at the path in the hosting README" is
not usable: it doesn't say what the file is, where it is or what the path is.

The Checklist Reviewer reads every set of instructions meant for Ken before
the Director tells him they're ready. Each checklist must meet this standard:

- Someone unfamiliar with the project can do it.
- Every term is explained the first time it appears.
- Every command can be copied and pasted as written, with full paths.
- Each step says where its inputs come from: a file, a 1Password item or a URL.
- Documentation is quoted or deep-linked, never "see the README".
- Each step ends with a check and the output Ken should expect.
- Where a secret is involved, the step names what must never be pasted or
  copied, and how to recognise it.
- Each step has a "Why you, not an agent" line naming the specific reason, such
  as root on the production host, a credential under Ken's account or a
  physical device.

The reviewer judges each of those reasons and says which one it accepts. Ken's
only gate is changing production (see above), so "needs approval" is not a
reason. A step with no reason, or only that one, goes back to an agent.

The reviewer posts its findings as a story comment that starts with
"Checklist Reviewer:", followed by numbered findings or "Approved".

The same rules as "How to approve" apply:

- The reviewer is a different session from the checklist's author. If the
  author is itself the Checklist Reviewer, a second agent in that role reviews.
- A review counts only when the Director sent the reviewer the checklist and
  the reviewer's report gives the comment's URL.
- The comment is never edited. A new finding or verdict goes in a new comment.

After a finding, the author fixes the checklist and it is reviewed again. The
Director tells Ken nothing until there is an "Approved" comment later than the
latest finding. This covers instructions given to Ken in chat as well as in
stories.

## Who reviews what

These rules govern PRs in both `BlacksmithPress/actual` and `BlacksmithPress/actual-hosting`.

Every PR needs **at least one approval from a role that didn't author it**. The
Director isn't a reviewer. Add every row that matches; the docs row applies only
when nothing else does:

| The PR changes                                                                                                                                                                                                                                                            | Required approver                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| App code in `packages/` (not `packages/docs/`)                                                                                                                                                                                                                            | Tester                                                  |
| UI changes in `packages/desktop-client` or `packages/component-library`, or `PRODUCT.md` or `DESIGN.md`                                                                                                                                                                   | + UX Designer                                           |
| Shared interfaces: `loot-core`, the database schema or migrations, sync/CRDT, the public API or CLI, or more than one package                                                                                                                                             | + Solution Architect                                    |
| The sync server, auth, encryption, bank sync, secrets, dependencies or `yarn.lock`, CI workflows, agent hooks, actual-hosting scripts, Dockerfiles and compose files, or the MCP grants files (actual-hosting `production/mcp/grants.json` and `mcp-staging/grants.json`) | + Security Analyst                                      |
| OpenSpec specs or changes, ADRs                                                                                                                                                                                                                                           | Solution Architect (+ Product Owner for product intent) |
| Release PRs: a version bump and fork news, or an actual-hosting source pin and release note                                                                                                                                                                               | Tester                                                  |
| Only docs (including `packages/docs/`), agent rules or test fixtures                                                                                                                                                                                                      | Any one non-author role                                 |

The Release & Operations Engineer may also approve CI workflows and
actual-hosting deploy scripts, but the Security Analyst must still approve them.

If the author is itself a required role (say, the Architect writes a spec),
another required role, or a second agent in the same role, approves instead.

## GitHub identity

Each role acts on GitHub as its own GitHub App bot (Ken, 2026-12-04), never as
Ken. The script names are `director`, `product-owner`, `architect`,
`developer`, `tester`, `release-ops`, `ux-designer`, `security-analyst` and
`reviewer` (the Checklist Reviewer); the bot is `blacksmithpress-<name>[bot]`.
All Directors share `director` and sign their comments with their own name
(for example "Penny").

Load the token in the same shell call as the `gh` or `git` commands that use
it, and stop if it failed. A failed load prints nothing, and `gh` then falls
back to Ken's login without a warning:

```bash
unset GH_TOKEN GITHUB_TOKEN; eval "$(~/.agents/bsp-gh-token.sh <name> <repo> --env)"; [ -n "$GH_TOKEN" ] || { echo TOKEN-FAILED; exit 1; }
```

- The `unset` comes first so that a token inherited from the shell can't pass
  the check when the load fails.
- Environment variables don't carry over between tool calls, so load it in
  every call. Retry once on failure, then stop and tell the Director.
- A token works for one repo (`actual`, `actual-hosting`, …) for one hour. A
  command that reads another repo needs that repo's token.
- The `eval` also sets the git author and committer, so commits made after it
  are the bot's.
- Push with the token, not the `origin` remote, which authenticates as Ken:
  `git -c credential.helper= -c credential.helper='!gh auth git-credential' push https://github.com/BlacksmithPress/<repo>.git <branch>`.
- The GitHub MCP tools are signed in as Ken. Use `gh` after the `eval` for
  anything that writes to GitHub.
- Never write the token to a file, log, commit or comment, never borrow
  another role's token, and never fall back to Ken's login when a permission
  is missing: stop and tell the Director which permission and why. No bot can
  push changes under `.github/workflows/`; say so in the issue and ask Ken.
- `gh api user` fails for a bot token (HTTP 403). Check the identity with
  `~/.agents/bsp-gh-token.sh <name> <repo> --check`.

Labels hand out work: `agent:<name>` on an issue assigns it to that role (one
`agent:*` label at a time). The role adds `agent:working` when it picks the
issue up and removes it when it opens the PR or hands the issue back.

## How to approve

Reviewers submit a real PR review from their own identity:

- `gh pr review <n> --approve --body "🤖 <what was checked>"`
- `gh pr review <n> --request-changes --body "🤖 <numbered findings>"`. Each
  finding names the file and line and gives a concrete failing case.

GitHub shows which role reviewed and refuses an approval from the PR's own
author. A review counts only when:

- the reviewer's role is a required role for the PR (see the table above), and
  the reviewer's report to the Director gives the review's URL;
- the reviewer isn't the session that authored the PR (a second session in the
  author's role uses the same bot, so GitHub can't stop it; the Director does).

A PR is approved when every required role has an approving review later than
its latest request for changes, and no commits were pushed after the approval
except merges of `development`. The Product Owner reviews the same way, and
does nothing else on GitHub.

An approval also completes the story's "Code review" task. The reviewer ticks
it, as the owner of that task. The reviewer bot can't write to issues or
stories, so the Director comments on the story with the review's URL. Every
agent uses one Shortcut user, so that link is what shows the review wasn't the
author's.

A story with several PRs (say, a spec PR and then an implementation PR) has its
"Code review" task ticked by the reviewer of the PR that finishes the story's
last open task. The approvals of the earlier PRs are linked on the story.

Older stories' task text may still say "a person reviewed the PR". The rule in
this file wins.

## Merging

This section is how primer rule 27, "Green merges itself", applies to this
team: a PR merges itself once it is both approved and green.

- Open PRs without auto-merge.
- Once a PR is approved, the Director turns on auto-merge. Only in a repo that
  has no required check at all does the Director merge it directly. Required
  checks are never removed in order to merge.
- A failing check or unresolved `Changes requested` blocks the merge. Nobody
  merges past it.
- A red Fork CI push run on `development` stops the line. The Director pauses
  merges into `development` until a fix or a revert lands and its push run is
  green.

## Repository settings

Settings changes aren't PRs, so they don't go through the review matrix. A
change to branch protection, required checks, Actions enablement or repository
secrets needs a Security Analyst approval, recorded as a comment on its Shortcut
story, before it's made. The story also records a snapshot of the old settings
and the rollback command. sc-568 is the example.

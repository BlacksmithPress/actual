#!/bin/sh
# Shared agent guard for shell/Bash commands (Claude PreToolUse[Bash],
# Codex PreToolUse[^Bash$], Cursor beforeShellExecution via adapter).
#
# Deterministically enforces the project's git-safety, gh and workspace rules
# that used to live as prose in AGENTS.md / .github/agents/pr-and-commit-rules.md.
# Reads the command from `.tool_input.command` on stdin. Exit code 2 + stderr
# blocks the call and feeds the reason back to the agent.
#
# Best-effort by design: it catches the honest mistakes agents actually make
# (plain push-to-main, a forgotten [AI] commit prefix, --no-verify, yarn in a
# workspace). It does NOT try to defend against deliberate evasion via unusual
# shell forms (git global options before the subcommand, `git commit -F`/`-C`/
# `--amend`, etc.) — CI and branch protection are the real gates for what lands.

block() {
  echo "$1" >&2
  exit 2
}

# A missing jq gets its own actionable block, distinct from the
# malformed-payload block below.
. "$(dirname "$0")/common.sh"
require_jq

# Fail closed: a malformed payload (jq parse failure) blocks rather than allows.
cmd=$(jq -r '.tool_input.command // empty' 2>/dev/null) ||
  block "Blocked: could not parse the hook payload (.tool_input.command)."
[ -z "$cmd" ] && exit 0

# Enforce: always run yarn from the repo root, never in a child workspace.
# Catch cd/pushd into a package dir, or `yarn --cwd packages/...`.
case "$cmd" in
  *"cd packages/"* | *"cd ./packages/"* | *"cd packages "* | *"cd ./packages "* | \
    *"pushd packages/"* | *"pushd ./packages/"* | *"pushd packages "* | *"pushd ./packages "* | \
    *"yarn --cwd packages/"* | *"yarn --cwd ./packages/"* | *"yarn --cwd packages "* | *"yarn --cwd ./packages "* | \
    *"yarn --cwd=packages/"* | *"yarn --cwd=./packages/"* | *"yarn --cwd=packages "* | *"yarn --cwd=./packages "*)
    case "$cmd" in
      *yarn*)
        block "Blocked: run yarn from the repo root, not a child workspace (AGENTS.md). Use 'yarn workspace <name> <cmd>' from the root instead." ;;
    esac ;;
esac

# Drop heredoc bodies: they are data, not commands, and an apostrophe in one
# would pair with a later quote below and hide real flags (#551). A `<<` only
# starts a heredoc outside quotes; `<<<` is a here-string.
# shortcut: a `<<` inside "$(...)" is not recognised, so that body stays and
# is blanked with its quoted string; a real shell parser would fix that.
nobody=$(printf '%s\n' "$cmd" | awk -v sq="'" -v dq='"' '
  function scan(line,   i, n, c, rest, d) {
    n = length(line)
    for (i = 1; i <= n; i++) {
      c = substr(line, i, 1)
      if (q == sq) { if (c == sq) q = ""; continue }
      if (c == "\\") { i++; continue }
      if (q == dq) { if (c == dq) q = ""; continue }
      if (c == sq || c == dq) { q = c; continue }
      if (substr(line, i, 3) == "<<<") { i += 2; continue }
      if (substr(line, i, 2) != "<<") continue
      rest = substr(line, i + 2); i++
      tabs = substr(rest, 1, 1) == "-"
      if (tabs) rest = substr(rest, 2)
      sub(/^[ \t]+/, "", rest)
      if (!match(rest, /^[^ \t;&|<>()]+/)) continue
      d = substr(rest, 1, RLENGTH)
      gsub(/[\\"'"'"']/, "", d)
      delim[++nd] = d; strip[nd] = tabs
    }
  }
  {
    if (h < nd) {
      line = $0
      if (strip[h + 1]) sub(/^\t+/, "", line)
      if (line == delim[h + 1]) h++
      next
    }
    print
    scan($0)
  }')

# Match command text, not text inside quoted bodies (a review or comment that
# mentions a git command): blank out quoted strings that contain whitespace.
# A quoted single word (a flag such as "--force") stays visible. The
# commit-message check below keeps $cmd.
scmd=$(printf '%s' "$nobody" | tr '\n' ' ' | sed "s/\"[^\"]*[[:space:]][^\"]*\"//g; s/'[^']*[[:space:]][^']*'//g")

# Everything below only applies to actual git invocations. Match `git` as a
# whole token (not a substring) so commands that merely mention git — e.g.
# `rg "git config" AGENTS.md` — aren't falsely blocked.
is_git=0
set -f
for tok in $scmd; do
  [ "$tok" = "git" ] && {
    is_git=1
    break
  }
done
set +f
[ "$is_git" -eq 1 ] || exit 0

# Never skip git hooks.
case "$scmd" in
  *--no-verify* | *--no-gpg-sign*)
    block "Blocked: skipping git hooks (--no-verify/--no-gpg-sign) is forbidden." ;;
esac

# Never change git config (reads are fine).
case "$scmd" in
  *"git config"*)
    case "$scmd" in
      *--get* | *--list* | *" -l "* | *" -l") ;;
      *) block "Blocked: 'git config' changes are forbidden." ;;
    esac ;;
esac

# Never force-push or push to main/master.
case "$scmd" in
  *"git push"*)
    case "$scmd" in
      *--force* | *" -f "* | *" -f")
        block "Blocked: force push only on explicit user request. Use --force-with-lease and confirm with the user first." ;;
    esac
    # Match main/master only as a whole ref/token (padding avoids matching
    # branches like "maintenance" or "main-feature"). Also catch explicit
    # refspecs like `HEAD:refs/heads/main` / `origin refs/heads/master`.
    case " $scmd " in
      *" main "* | *" master "* | *":main "* | *":master "* | \
        *" refs/heads/main "* | *" refs/heads/master "* | \
        *":refs/heads/main "* | *":refs/heads/master "*)
        block "Blocked: never push to main/master. Push the feature branch instead." ;;
    esac ;;
esac

# Commit messages must start with [AI].
case "$scmd" in
  *"git commit"*)
    # The [AI] rule applies to the commit subject, which git takes from the
    # FIRST -m/--message flag (later -m flags become body paragraphs, e.g. a
    # Co-Authored-By trailer). ${var#pattern} strips the shortest matching
    # prefix, i.e. finds the first occurrence; when both flag spellings are
    # present, the longer remainder is the one whose flag came first.
    rest=''
    case "$cmd" in
      *" --message"*)
        rest=${cmd#*" --message"}
        rest=${rest#=} ;;
    esac
    case "$cmd" in
      *" -m"*)
        m_rest=${cmd#*" -m"}
        [ ${#m_rest} -gt ${#rest} ] && rest=$m_rest ;;
    esac
    # First line of the remainder tells us the message form. An empty result
    # means no inline message (editor/--amend/-F) — left alone.
    first=$(printf '%s\n' "$rest" | sed -n '1s/^[[:space:]]*//p')
    msg=''
    case "$first" in
      *'$('*'<<'*)
        # Heredoc via command substitution: -m "$(cat <<'EOF' ... EOF)".
        # The subject is the first non-blank line of the heredoc body (git's
        # default cleanup strips leading blank lines).
        msg=$(printf '%s\n' "$rest" | sed -n '2,$p' |
          sed -n '/[^[:space:]]/{s/^[[:space:]]*//;p;q;}') ;;
    esac
    # Inline string: strip one leading quote, truncate at the next quote
    # (good enough for a prefix check). Also the fallback when the heredoc
    # pattern matched but no body line followed — e.g. a single-line <<<
    # here-string — so a statically unknowable message fails closed instead
    # of slipping past as empty.
    [ -n "$msg" ] || msg=$(printf '%s\n' "$first" | sed "s/^['\"]//; s/['\"].*//")
    case "$msg" in
      "" | "[AI]"*) ;;
      *) block "Blocked: commit messages must start with '[AI]'. Got: $msg" ;;
    esac ;;
esac

exit 0

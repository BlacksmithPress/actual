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

# Match command text, not data: drop heredoc bodies and quoted strings that
# contain whitespace (a review or comment that mentions a git command). A
# quoted single word (a flag such as "--force") stays visible. One pass tracks
# quotes, comments and heredocs together, so an apostrophe in a heredoc body or
# a comment cannot pair with a later quote and hide a flag (#551). Fail closed:
# when the parse is ambiguous (an unbalanced quote, an unterminated heredoc, a
# `<<` without a plain-word delimiter, inside (( )), [ ] or double quotes, or
# a line continuation before a heredoc body) awk exits 3 and
# the checks below match the raw command instead. The commit-message check
# below keeps $cmd.
scmd=$(printf '%s\n' "$cmd" | awk -v sq="'" -v dq='"' '
  function fail() { bad = 1; exit 3 }
  function emit(s) { if (q == "") out = out s; else buf = buf s }
  # A span holding $( or a backtick runs commands, so it stays visible.
  function close_q() { if (buf !~ /[ \t\n]/ || buf ~ /\$\(|`/) out = out buf; q = "" }
  function scan(line,   i, n, c, p, rest, d, tabs) {
    n = length(line); p = " "; cont = 0
    for (i = 1; i <= n; i++) {
      c = substr(line, i, 1)
      if (q == sq) { buf = buf c; if (c == sq) close_q(); continue }
      if (c == "\\") { emit(substr(line, i, 2)); if (i++ == n) cont = 1; continue }
      # A heredoc inside "$(...)" is not tracked: its body could pair quotes.
      if (q == dq) { if (substr(line, i, 2) == "<<") fail(); buf = buf c; if (c == dq) close_q(); continue }
      if (c == sq || c == dq) { q = c; buf = c; p = c; continue }
      # A word-start # begins a comment: keep its text visible, parse nothing.
      if (c == "#" && index(" \t;&|()", p)) { out = out substr(line, i); return }
      p = c
      two = substr(line, i, 2)
      # Arithmetic (( )) or $[ ], and tests [ ] or [[ ]]: no heredoc inside.
      if (two == "((" || c == "[") { depth++; out = out c; continue }
      if ((two == "))" || c == "]") && depth) { depth--; out = out c; continue }
      if (substr(line, i, 3) == "<<<") { out = out "<<<"; i += 2; continue }
      if (two != "<<") { out = out c; continue }
      if (depth) fail()
      rest = substr(line, i + 2)
      tabs = substr(rest, 1, 1) == "-"
      if (tabs) rest = substr(rest, 2)
      sub(/^[ \t]+/, "", rest)
      if (!match(rest, /^[^ \t;&|<>()]+/)) fail()
      d = substr(rest, 1, RLENGTH)
      gsub(/[\\"'"'"']/, "", d)
      if (d !~ /^[A-Za-z0-9_]+$/) fail()
      delim[++nd] = d; strip[nd] = tabs
      out = out two; i++
    }
  }
  {
    if (h < nd) {
      line = $0
      if (strip[h + 1]) sub(/^\t+/, "", line)
      if (line == delim[h + 1]) h++
      next
    }
    scan($0)
    if (h < nd && (q != "" || cont)) fail()
    emit(" ")
  }
  END { if (bad || q != "" || h < nd) exit 3; printf "%s", out }') ||
  scmd=$(printf '%s' "$cmd" | tr '\n' ' ')

# Everything below only applies to actual git invocations. Match `git` as a
# whole token (not a substring) so commands that merely mention git — e.g.
# `rg "git config" AGENTS.md` — aren't falsely blocked. Shell punctuation
# splits tokens too, so `$(git`, `;git` and `/usr/bin/git` count.
is_git=0
set -f
for tok in $(printf '%s' "$scmd" | tr -c 'A-Za-z0-9_.-' ' '); do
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

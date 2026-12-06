#!/bin/sh
# Fail-closed tests for git-guard.sh's heredoc and quote parsing (#551): when
# the parse is ambiguous the guard checks the raw command. Feeds sample hook
# payloads on stdin and asserts the exit code; nothing is executed.
# Run: sh scripts/agent-hooks/git-guard.test.sh

dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
fail=0

# t <expected exit> <name> <command>
t() {
  jq -n --arg c "$3" '{tool_input:{command:$c}}' | "$dir/git-guard.sh" >/dev/null 2>&1
  got=$?
  if [ "$got" -eq "$1" ]; then echo "ok   $2"; else echo "FAIL $2 (want $1, got $got)"; fail=1; fi
}

t 2 'arithmetic shift is not a heredoc' 'echo $((1<<2))
git push --force origin br'
t 2 'arithmetic shift with a matching line' 'echo $((1<<2))
git push --force origin br
2'
t 2 'old-style $[ ] arithmetic shift' 'echo $[1<<2]
git push --force origin br
2'
t 2 '<< in a comment is not a heredoc' 'echo hi # <<EOF
git push --force origin br
EOF'
t 2 'apostrophe in a comment is not a quote' "echo hi # it's
git push --force origin br 'a b'"
t 2 'apostrophe inside double quotes' "echo \"it's\"; git push --force origin br 'a b'"
t 2 'unbalanced quote' "echo it's; git push --force origin br"
t 2 'unterminated heredoc' 'cat <<EOF
git push --force origin br'
t 2 'heredoc without a delimiter' 'cat <<
git push --force origin br'
t 2 'no-verify after an arithmetic shift' 'echo $((1<<2))
git commit --no-verify -m "[AI] x"
2'
t 2 'command substitution in double quotes' 'echo "$(git push --force origin br)"'
t 2 'quote in a heredoc inside "$(...)"' "git commit -m \"\$(cat <<'EOF'
[AI] a\"b
EOF
)\"; git push --force origin br #\""
t 2 'line continuation before a heredoc body' 'cat <<EOF \
; git push --force origin br
EOF'
t 0 'comment body with an apostrophe' "gh pr comment 5 -b \"it's fine to discuss git push --force\""
t 0 'terminated heredoc body is data' "cat > n.txt <<'EOF'
it's git push --force origin br
EOF"

exit "$fail"

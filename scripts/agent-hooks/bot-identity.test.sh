#!/bin/sh
# Acceptance tests for bot-identity.sh and git-guard.sh (#547). Feeds sample
# hook payloads on stdin and asserts the exit code; nothing is executed.
# Run: sh scripts/agent-hooks/bot-identity.test.sh

dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
fail=0

# t <hook> <expected exit> <name> <command>
t() {
  jq -n --arg c "$4" '{tool_input:{command:$c}}' | "$dir/$1" >/dev/null 2>&1
  got=$?
  if [ "$got" -eq "$2" ]; then echo "ok   $3"; else echo "FAIL $3 (want $2, got $got)"; fail=1; fi
}
tok='eval "$(~/.agents/bsp-gh-token.sh developer actual --env)"; '

b=bot-identity.sh
t $b 2 'gh pr comment without token' 'gh pr comment 5 -b hi'
t $b 2 'gh issue edit without token' 'gh issue edit 5 --add-label x'
t $b 2 'gh api POST without token' 'gh api -X POST repos/o/r/issues/1/comments -f body=x'
t $b 2 'gh api -f without token' 'gh api repos/o/r/issues/1/comments -f body=x'
t $b 2 'git push without token' 'git push https://github.com/o/r.git br'
t $b 2 'git push origin even with token' "${tok}git push origin br"
t $b 2 'git push -u origin even with token' "${tok}git push -u origin br"
t $b 0 'gh pr view read' 'gh pr view 5 -R o/r'
t $b 0 'gh api GET read' 'gh api repos/o/r/pulls/5'
t $b 0 'gh api -X GET read' 'gh api -X GET repos/o/r/pulls/5'
t $b 0 'gh pr comment with token' "${tok}gh pr comment 5 -b hi"
t $b 0 'push to URL with token' "${tok}git -c credential.helper= -c credential.helper='!gh auth git-credential' push https://github.com/o/r.git br"
t $b 0 'text that mentions gh pr merge' 'rg "gh pr merge" docs/'
t $b 0 'git status' 'git status'

g=git-guard.sh
t $g 2 'git config write' 'git config user.name x'
t $g 0 'git config read' 'git config --get user.name'
t $g 0 'review body mentions git config' 'gh pr review 5 --comment -b "do not run git config here"'
t $g 0 'multi-line body mentions git push -f' "gh pr comment 5 -b \"line one
git push -f is bad\""
t $g 2 'force push still blocked' 'git push -f origin br'
t $g 2 'no-verify still blocked' 'git commit --no-verify -m "[AI] x"'
t $g 2 'commit without [AI]' 'git commit -m "fix thing"'
t $g 0 'commit with [AI]' 'git commit -m "[AI] fix thing"'
t $g 2 'quoted flag after -m' 'git commit -m "[AI] x" "--no-verify"'
t $g 2 'quoted flag before -m' 'git commit "--no-verify" -m "[AI] x"'
t $g 2 'double-quoted --force' 'git push "--force" origin br'
t $g 2 'single-quoted --force' "git push '--force' origin br"
t $g 0 'quoted body mentioning the flag' 'gh pr comment 5 -b "never use --no-verify here"'

# #551: an apostrophe in a heredoc body must not pair with a later quote.
t $g 2 'heredoc apostrophe cannot hide --force' "cat > n.txt <<EOF
it's done
EOF
git push --force origin br 'a b'"
t $g 2 'heredoc apostrophe cannot hide git config' "cat > n.txt <<-EOF
	it's done
	EOF
git config user.name 'a b'"
t $g 0 'heredoc body mentioning git push --force' "cat > n.txt <<'EOF'
git push --force origin br
EOF"
t $g 2 'quoted << is not a heredoc' 'gh pr comment 5 -b "use cat <<EOF"
git push -f origin br'
t $g 2 'here-string is not a heredoc' 'cat <<< x
git push -f origin br'
t $g 0 'commit heredoc with apostrophe' "git commit -m \"\$(cat <<'EOF'
[AI] it's fixed
EOF
)\""
t $g 2 'commit heredoc without [AI]' "git commit -m \"\$(cat <<'EOF'
it's fixed
EOF
)\""

exit "$fail"

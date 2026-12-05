#!/bin/sh
# Agent guard (#547): GitHub writes must act as a bot, not as Ken. Blocks
# `gh` writes and `git push` in a command that doesn't load a bot token
# (bsp-gh-token.sh), and any push to the `origin` remote (it authenticates as
# Ken). Wired next to no-repo-admin.sh for Claude, Codex and Cursor.
# Reads (`gh pr view`, `gh api` GET) pass. Exit 2 + stderr blocks the call.
# shortcut: reads command text only, like no-repo-admin.sh; `sh -c`, aliases
# and other harnesses get around it. A speed bump, not a boundary.

. "$(dirname "$0")/common.sh"
require_jq

block() {
  echo "Blocked: $1 Load a bot token in the same call first: eval \"\$(~/.agents/bsp-gh-token.sh <name> <repo> --env)\" (docs/agents/team.md). (scripts/agent-hooks/bot-identity.sh)" >&2
  exit 2
}

cmd=$(jq -re '.tool_input | objects | .command // ""' 2>/dev/null) ||
  block "could not read the hook payload (.tool_input.command)."
[ -z "$cmd" ] && exit 0

case "$cmd" in *bsp-gh-token.sh*) loaded=1 ;; *) loaded=0 ;; esac

# $1: one command segment; only a segment that runs gh or git is inspected.
check_segment() {
  set -f
  set -- $1
  while [ $# -gt 0 ]; do
    case "$1" in *=* | env | command | exec | sudo | time | nohup | --) shift ;; *) break ;; esac
  done
  case "${1:-}" in
    gh | */gh) tool=gh ;;
    git | */git) tool=git ;;
    *) return 0 ;;
  esac
  shift
  words='' writes=0 skip=0
  for t; do
    if [ "$skip" -eq 1 ]; then
      skip=0
      continue
    fi
    case "$t" in
      -R | --repo | --hostname | -C | -c) skip=1 ;;
      -X | --method) skip=1 ;;
      -f | -F | --field | --raw-field | --input | -f?* | -F?* | --field=* | --raw-field=* | --input=*) writes=1 ;;
      -X?* | --method=*) writes=1 ;;
      -*) ;;
      *) words="$words $t" ;;
    esac
  done
  # `-X METHOD` as separate tokens: any method but GET is a write.
  case " $* " in
    *" -X "[Gg][Ee][Tt]" "* | *" --method "[Gg][Ee][Tt]" "*) ;;
    *" -X "* | *" --method "*) writes=1 ;;
  esac
  case " $* " in *" -XGET "* | *" -Xget "* | *" --method=GET "*) writes=0 ;; esac
  set -- $words
  if [ "$tool" = git ]; then
    [ "${1:-}" = push ] || return 0
    for w in "$@"; do
      [ "$w" = origin ] && block "'git push origin' authenticates as Ken; push to the BlacksmithPress URL with the bot's credential helper."
    done
    [ "$loaded" -eq 1 ] || block "'git push' without a bot token would act as Ken."
    return 0
  fi
  [ "$loaded" -eq 1 ] && return 0
  case "${1:-}" in
    api) [ "$writes" -eq 1 ] && block "this 'gh api' write would act as Ken." ;;
    pr) case "${2:-}" in create | merge | comment | review | edit | close | reopen | ready | lock | unlock | update-branch) block "'gh pr ${2}' would act as Ken." ;; esac ;;
    issue) case "${2:-}" in create | comment | edit | close | reopen | delete | transfer | pin | unpin | lock | unlock) block "'gh issue ${2}' would act as Ken." ;; esac ;;
    release | label | workflow | run) case "${2:-}" in create | edit | delete | run | rerun | cancel) block "'gh $1 ${2}' would act as Ken." ;; esac ;;
  esac
  return 0
}

# Blank quoted strings so their text and any ; | & inside them aren't parsed.
segments=$(printf '%s' "$cmd" | tr '\n' ';' | sed "s/\"[^\"]*\"//g; s/'[^']*'//g" | tr ';|&()`' '\n\n\n\n\n\n')
while IFS= read -r seg; do
  check_segment "$seg"
done <<EOF
$segments
EOF

exit 0

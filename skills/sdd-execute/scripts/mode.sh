#!/usr/bin/env bash
# Режим выбирается для локального репозитория. Чтение не создаёт документов.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
usage='mode.sh [show | set safe|strict | paths ИМЯ | prepare ИМЯ]'
case "${1:-show}" in
  --help) printf '%s\n' "$usage"; exit 0 ;;
  show) [ "$#" -le 1 ] || fail "$usage" ;;
  paths|prepare) [ "$#" = 2 ] || fail "$usage"; change_id "$2" ;;
  set) [ "$#" = 2 ] && [[ "$2" =~ ^(safe|strict)$ ]] || fail "$usage" ;;
  *) fail "$usage" ;;
esac
root=$(repository)
if [ "${1:-}" = set ]; then git -C "$root" config --local --replace-all sdd.mode "$2"; fi
mode=$(sdd_mode "$root")
printf 'mode: %s\n' "$mode"
case "${1:-show}" in show|set) exit 0 ;; esac
slug=$2
state="$root/.sdd/$slug"
dir="$root/docs/sdd/$slug"
registry=none
trace="$state/trace.md"
if [ "$mode" = strict ]; then
  registry="$root/REQUIREMENTS.md"
  trace="$dir/trace.md"
fi
if [ "$1" = prepare ]; then
  state_home "$root"
  legacy="$root/.sdd/local/changes/$slug"
  if [ -e "$legacy" ] || [ -L "$legacy" ]; then
    fail 'обнаружено личное изменение. Продолжи по прежнему пути в safe или выбери свободное имя'
  fi
  if [ -e "$state" ] || [ -L "$state" ]; then
    validate_state "$state" "$root"
    [ "$root/$(cat "$state/plan-path")" = "$dir/plan.md" ] || fail 'другое основание задачи: выбери свободное имя'
  fi
  ensure_directory "$root/docs"
  ensure_directory "$root/docs/sdd"
  ensure_directory "$dir"
  files=("$root/GLOSSARY.md" "$dir/spec.md" "$dir/plan.md" "$trace")
  if [ "$mode" = strict ]; then
    files+=("$registry")
  else
    git -C "$root" check-ignore -q -- ".sdd/$slug/trace.md" || fail 'локальный итог виден Git'
  fi
  for path in "${files[@]}"; do
    [ ! -L "$path" ] && { [ ! -e "$path" ] || [ -f "$path" ]; } || fail "небезопасный путь: $path"
  done
fi
printf 'glossary: %s/GLOSSARY.md\nregistry: %s\nspec: %s/spec.md\nplan: %s/plan.md\ntrace: %s\nstate: %s\n' "$root" "$registry" "$dir" "$dir" "$trace" "$state"

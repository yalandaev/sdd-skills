#!/usr/bin/env bash
# Детерминированная сводка. По умолчанию только stdout.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
usage='requirements.sh [--check | --write]'
[ "$#" -le 1 ] || fail "$usage"
case "${1:-}" in --help) echo "$usage"; exit 0 ;; ''|--check|--write) ;; *) fail "$usage" ;; esac
root=$(repository)
cd -- "$root"
mode=$(sdd_mode "$root")
[ "$mode" = strict ] || fail 'реестр проекта доступен в strict. В safe используются только материалы прогона'
base=$root; rel=docs/sdd
safe_directory "$root/docs" "$root/docs"
cd -- "$base"
safe_directory "$base/$rel" "$base/$rel"
dest="$base/REQUIREMENTS.md"
[ ! -L "$dest" ] && { [ ! -e "$dest" ] || [ -f "$dest" ]; } || fail 'небезопасный путь реестра'
shopt -s nullglob
export LC_COLLATE=C
specs=()
for file in "$rel"/*/spec.md; do
  dir=${file%/*}
  safe_directory "$base/$dir" "$base/$dir"
  [ -s "$file" ] && [ -f "$file" ] && [ ! -L "$file" ] || fail "проверь $file"
  if [ "$mode" = strict ] && grep -Eq '^Статус: реализовано[.]?[[:space:]]*$' "$file"; then
    if [ -f "$dir/trace.md" ] || grep -Eq '^[[:blank:]]*\|[[:blank:]]*(FT|QA)-[0-9]+[[:blank:]]+`' "$file"; then
      bash "$script_dir/trace.sh" "$file" "$dir/plan.md" "$dir/trace.md" >/dev/null
    fi
  fi
  specs+=("$file")
done
[ "${#specs[@]}" -gt 0 ] || fail 'нет спецификаций'
body=$(awk -v mode="$mode" -f "$script_dir/requirements.awk" "${specs[@]}")
hash=$(printf '%s\n' "$body" | git hash-object --stdin)
emit() { printf '<!-- sdd-registry-v1 %s -->\n%s\n' "$hash" "$body"; }
case "${1:-}" in
  '') emit ;;
  --check) [ -f "$dest" ] && emit | cmp -s - <(sed 's/\r$//' "$dest") || fail 'реестр отсутствует или устарел' ;;
  --write)
    tmp=$(mktemp "$base/.sdd-register.XXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    emit > "$tmp"
    if [ -e "$dest" ]; then
      old=$(sed -e 's/\r$//' -e '1d' "$dest" | git hash-object --stdin)
      [ "$(head -n 1 "$dest" | tr -d '\r')" = "<!-- sdd-registry-v1 $old -->" ] || fail 'ручной или изменённый реестр, не перезаписываю'
      cmp -s "$tmp" "$dest" && exit 0
    fi
    mv -- "$tmp" "$dest" ;;
esac

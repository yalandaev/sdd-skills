#!/usr/bin/env bash
# Список вариантов приёмки и структурная сверка по зафиксированной спеке.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
usage='trace.sh SPEC [PLAN [TRACE]]'
if [ "${1:-}" = --help ]; then echo "$usage"; exit 0; fi
[ "$#" -ge 1 ] && [ "$#" -le 3 ] || fail "$usage"
files=()
for file in "$@"; do
  [ -s "$file" ] && [ -f "$file" ] && [ ! -L "$file" ] || fail "нет обычного непустого файла: $file"
  files+=("$(dirname -- "$file")/$(basename -- "$file")")
done
# Служебный статус меняется при закрытии. Остальные строки фиксируют и порядок Examples.
digest() { sed -e 's/\r$//' -e '/^Статус: \(черновик\|согласовано\|реализовано\)\.\{0,1\}[[:blank:]]*$/d' -- "$1" | git hash-object --stdin; }
plan=''
if [ "$#" -ge 2 ]; then plan=$(digest "$2"); fi
awk -v digest="$(digest "$1")" -v plan="$plan" -v count="$#" -f "$script_dir/trace.awk" "${files[@]}"

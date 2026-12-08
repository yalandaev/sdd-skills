#!/usr/bin/env bash
# Извлечение одной задачи без ложных границ внутри блоков кода.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
if [ "${1:-}" = --help ]; then
  printf 'Использование: bash task-brief.sh PLAN.md T-001\nЗаголовок: ### T-001 — Название; подразделы задачи уровня 4 и ниже.\n'; exit 0
fi
[ "$#" -eq 2 ] || fail 'нужны путь плана и ID задачи'
[ -f "$1" ] || fail 'файл плана не найден'
[[ "$2" =~ ^T-[0-9]+$ ]] || fail 'ожидается ID вида T-001'
awk -v wanted="$2" '
  { sub(/\r$/, ""); line=$0 }
  /^[ ]{0,3}(```+|~~~+)/ {
    marker=line; sub(/^[ ]*/, "", marker)
    first=substr(marker,1,1); length_marker=0
    while (substr(marker,length_marker+1,1)==first) length_marker++
    if (fence=="") { fence=first; fence_length=length_marker }
    else if (first==fence && length_marker>=fence_length && substr(marker,length_marker+1) ~ /^[ \t]*$/) { fence="" }
    if (active) buffer=buffer line "\n"
    next
  }
  fence=="" && /^#{1,3}[ \t]+/ {
    active=0
    if (line ~ ("^###[ \t]+" wanted "([ \t]|$)")) { count++; active=1 }
  }
  active { buffer=buffer line "\n" }
  END {
    if (count==0) { print "Ошибка: задача не найдена" > "/dev/stderr"; exit 3 }
    if (count!=1) { print "Ошибка: ID задачи повторяется" > "/dev/stderr"; exit 4 }
    printf "%s", buffer
  }
' "$1"

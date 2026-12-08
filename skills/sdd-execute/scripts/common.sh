#!/usr/bin/env bash
# Общие функции; скрипт подключается помощниками, отдельно не запускается.
set -euo pipefail

fail() { printf 'Ошибка: %s\n' "$*" >&2; exit 2; }
require() { command -v "$1" >/dev/null 2>&1 || fail "не найдена команда $1"; }
physical_dir() {
  local resolved native
  resolved=$(CDPATH='' cd -- "$1" && pwd -P) || return
  # Git Bash имеет /tmp и /c/... для одного каталога. Сравниваем одну форму.
  if command -v cygpath >/dev/null 2>&1; then
    native=$(cygpath -am "$resolved")
    if [[ "$native" =~ ^([A-Za-z]):/(.*)$ ]]; then
      printf '/%s/%s\n' "$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')" "${BASH_REMATCH[2]}"
      return
    fi
  fi
  printf '%s\n' "$resolved"
}
repository() {
  local found
  found=$(git -C "${1:-.}" rev-parse --show-toplevel 2>/dev/null) || fail 'нужен рабочий Git-репозиторий'
  physical_dir "$found"
}
safe_directory() {
  local target=$1 expected=$2
  [ ! -L "$target" ] || fail "символическая ссылка вместо папки состояния: $target"
  [ -d "$target" ] || fail "нет папки $target"
  [ "$(physical_dir "$target")" = "$expected" ] || fail "папка ведёт за пределы ожидаемого пути: $target"
}
resolve_plan() {
  local root=$1 relative=$2 current component
  local parts=()
  case "$relative" in
    ''|/*|*\\*|*$'\n'*|*$'\r'*|.[gG][iI][tT]|.[gG][iI][tT]/*|.[sS][dD][dD]|.[sS][dD][dD]/*) fail 'план должен быть файлом проекта вне .git и .sdd' ;;
  esac
  case "/$relative/" in *'/../'*|*'/./'*|*'//'*) fail 'нужен нормализованный относительный путь плана' ;; esac
  IFS=/ read -r -a parts <<< "$relative"
  current=$root
  for component in "${parts[@]:0:${#parts[@]}-1}"; do
    current="$current/$component"
    safe_directory "$current" "$current"
  done
  [ -f "$root/$relative" ] && [ ! -L "$root/$relative" ] && [ -s "$root/$relative" ] || fail 'план должен быть непустым обычным файлом'
  printf '%s\n' "$root/$relative"
}
validate_state() {
  local state=$1 root=$2
  case "$state" in "$root/.sdd/"*) ;; *) fail 'состояние должно находиться в .sdd этого репозитория' ;; esac
  safe_directory "$root/.sdd" "$root/.sdd"
  safe_directory "$state" "$state"
  [ -f "$state/state-version" ] && [ "$(cat "$state/state-version")" = 1 ] || fail 'неизвестное или незавершённое состояние; не перезаписываю'
  for item in plan-path plan-initial.hash progress.md; do
    [ -f "$state/$item" ] && [ ! -L "$state/$item" ] || fail "повреждено состояние: $item"
  done
  for item in checks reports tasks; do safe_directory "$state/$item" "$state/$item"; done
}

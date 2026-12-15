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
sdd_mode() {
  local value rc
  if value=$(git -C "$1" config --local --get-all sdd.mode); then
    case "$value" in safe|strict) printf '%s\n' "$value" ;; *) fail 'нужен один режим sdd.mode: safe или strict' ;; esac
  else
    rc=$?
    [ "$rc" = 1 ] || fail 'не удалось прочитать режим проекта'
    printf 'safe\n'
  fi
}
change_id() {
  case "$1" in ''|.|..|*/*|*\\*|*$'\n'*|*$'\r'*|[Ll][Oo][Cc][Aa][Ll]) fail 'нужно имя изменения одним сегментом, local зарезервирован' ;; esac
}
ensure_directory() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir -- "$1"; fi
  safe_directory "$1" "$1"
}
check_private_index() {
  local root=$1 tracked
  tracked=$(git -C "$root" ls-files --cached -- .sdd) || fail 'не удалось проверить индекс'
  [ -z "$tracked" ] || fail 'в .sdd есть отслеживаемые файлы, локальная запись небезопасна'
}
state_home() {
  local root=$1
  check_private_index "$root"
  ensure_directory "$root/.sdd"
  if [ ! -e "$root/.sdd/.gitignore" ]; then
    (set -o noclobber; printf '*\n' > "$root/.sdd/.gitignore") || fail 'не удалось исключить .sdd'
  fi
  [ -f "$root/.sdd/.gitignore" ] && [ ! -L "$root/.sdd/.gitignore" ] &&
    [ "$(cat "$root/.sdd/.gitignore")" = '*' ] || fail 'проверь локальную .sdd/.gitignore, ожидается *'
}
private_plan() {
  [[ "$1" =~ ^\.sdd/local/changes/[^/]+/plan\.md$ ]]
}
resolve_plan() {
  local root=$1 relative=$2 current component
  local parts=()
  case "$relative" in
    ''|/*|*\\*|*$'\n'*|*$'\r'*|.[gG][iI][tT]|.[gG][iI][tT]/*|.[sS][dD][dD]) fail 'нужен файл плана проекта' ;;
    .[sS][dD][dD]/*) private_plan "$relative" || fail 'в .sdd разрешён только .sdd/local/changes/ИМЯ/plan.md' ;;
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
  local state=$1 root=$2 item version
  case "$state" in "$root/.sdd/"*) ;; *) fail 'состояние должно находиться в .sdd этого репозитория' ;; esac
  safe_directory "$root/.sdd" "$root/.sdd"
  safe_directory "$state" "$state"
  [ -f "$state/state-version" ] && [ ! -L "$state/state-version" ] || fail 'неизвестное или незавершённое состояние; не перезаписываю'
  version=$(cat "$state/state-version")
  case "$version" in 1|2) ;; *) fail 'неизвестная версия состояния' ;; esac
  for item in plan-path plan-initial.hash progress.md; do
    [ -f "$state/$item" ] && [ ! -L "$state/$item" ] || fail "повреждено состояние: $item"
  done
  # Проверка всей папки обязательна и для состояния без сохранённого режима.
  check_private_index "$root"
  git -C "$root" check-ignore -q -- ".sdd/${state##*/}/" || fail 'состояние задачи видно Git'
  if [ -e "$state/sdd-mode" ] || [ -L "$state/sdd-mode" ]; then
    [ -f "$state/sdd-mode" ] && [ ! -L "$state/sdd-mode" ] &&
      [ "$(cat "$state/sdd-mode")" = "$(sdd_mode "$root")" ] || fail 'режим изменился: возобнови задачу в исходном режиме'
  else
    [ "$version" = 1 ] && [ ! -e "$state/obligations.json" ] && [ ! -e "$state/trace.md" ] ||
      fail 'утерян режим состояния sdd-mode; проверь сохранённые материалы'
    [ "${3:-}" = resume ] && [ "$(sdd_mode "$root")" = safe ] ||
      fail 'для состояния без режима повтори init-state.sh с исходным планом в safe'
  fi
  if private_plan "$(cat "$state/plan-path")"; then
    [ "$(cat "$state/plan-path")" = ".sdd/local/changes/${state##*/}/plan.md" ] &&
      [ "$(sdd_mode "$root")" = safe ] || fail 'локальный план не соответствует изменению или режиму'
  fi
  for item in checks reports tasks; do safe_directory "$state/$item" "$state/$item"; done
}

# Только завершившийся обработчик сигнала оставляет interrupted без манифеста.
# Потеря маркера у принятой попытки не является основанием для перемещения.
recover_interrupted() {
  local state=$1 dir dest
  for dir in "$state/checks/"*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    [ ! -e "$dir/capture-complete" ] && [ ! -L "$dir/capture-complete" ] || continue
    [ ! -e "$dir/integrity.tsv" ] && [ ! -L "$dir/integrity.tsv" ] || continue
    [ -f "$dir/result.md" ] && [ ! -L "$dir/result.md" ] || continue
    awk '/^capture_status: / {n++; status=$2} /^exit_code: / {m++; code=$2}
      END {exit !(n==1 && m==1 && status=="interrupted" && (code==130 || code==143))}' "$dir/result.md" || continue
    ensure_directory "$state/interrupted"
    dest="$state/interrupted/${dir##*/}"
    [ ! -e "$dest" ] && [ ! -L "$dest" ] || fail "Конфликт попытки: $dest"
    mv -T -- "$dir" "$dest" || fail "Не удалось сохранить прерванную попытку: $dir"
    printf 'Прервана проверка: %s\n' "$dest" >&2
  done
}

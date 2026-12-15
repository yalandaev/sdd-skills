#!/usr/bin/env bash
# Создание состояния без присвоения согласований и статусов готовности.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
if [ "${1:-}" = --help ]; then
  printf 'Использование: bash init-state.sh PLAN [--change ИЗМЕНЕНИЕ]\nДля docs/sdd/ИЗМЕНЕНИЕ/plan.md или .sdd/local/changes/ИЗМЕНЕНИЕ/plan.md имя выводится из пути; для другого пути укажи --change.\nПовторный запуск сохраняет существующие записи и исходную версию плана.\n'; exit 0
fi
[ "$#" -eq 1 ] || { [ "$#" -eq 3 ] && [ "$2" = --change ]; } || fail 'нужны PLAN [--change ИЗМЕНЕНИЕ]'
require git
[ -f "$1" ] && [ ! -L "$1" ] || fail 'план должен быть существующим обычным файлом'
root=$(repository)
plan_dir=$(physical_dir "$(dirname -- "$1")")
plan="$plan_dir/$(basename -- "$1")"
case "$plan" in "$root/"*) ;; *) fail 'план должен находиться внутри текущего репозитория' ;; esac
plan_id=${plan#"$root/"}
plan=$(resolve_plan "$root" "$plan_id")
if [ "$#" -eq 3 ]; then
  slug=$3
else
  case "$plan_id" in docs/sdd/*/plan.md|.sdd/local/changes/*/plan.md) slug=${plan_id%/plan.md}; slug=${slug##*/} ;; *) fail 'для этого пути плана укажи --change ИЗМЕНЕНИЕ' ;; esac
fi
change_id "$slug"
mode=$(sdd_mode "$root")
if private_plan "$plan_id"; then
  [ "$mode" = safe ] && [ "$plan_id" = ".sdd/local/changes/$slug/plan.md" ] || fail 'локальный план не соответствует изменению или режиму'
fi
state="$root/.sdd/$slug"
if [ -e "$root/.sdd" ] || [ -L "$root/.sdd" ]; then safe_directory "$root/.sdd" "$root/.sdd"; fi
if [ -e "$state" ] || [ -L "$state" ]; then
  validate_state "$state" "$root" resume
  [ "$(cat "$state/plan-path")" = "$plan_id" ] || fail 'состояние принадлежит другому плану'
  if [ "$(cat "$state/state-version")" = 1 ]; then
    if [ ! -e "$state/sdd-mode" ]; then
      (set -o noclobber; printf 'safe\n' > "$state/sdd-mode") || fail 'не удалось закрепить режим'
    fi
    marker=$(mktemp "$state/.state-version.XXXXXX")
    printf '2\n' > "$marker"
    mv -- "$marker" "$state/state-version"
  fi
  recover_interrupted "$state"
  printf '%s\n' "$state"
  exit 0
fi
plan_hash=$(git hash-object --no-filters -- "$plan")
snapshot=$(bash "$script_dir/snapshot.sh" "$root")
state_home "$root"
mkdir -- "$state" || fail 'папка уже появилась; проверь состояние перед повтором'
printf '%s\n' "$mode" > "$state/sdd-mode"
mkdir -- "$state/checks" "$state/reports" "$state/tasks"
printf '%s\n' "$plan_id" > "$state/plan-path"
printf '%s\n' "$plan_hash" > "$state/plan-initial.hash"
{
  printf '# Состояние исполнения\n\n## Сводка\n\n'
  printf -- '- Этап: подготовка исполнения.\n- План: %s\n- Исходная контрольная сумма плана: %s\n' "$plan_id" "$plan_hash"
  printf -- '- Согласованная версия спеки: установить по подтверждению владельца.\n- Согласованная версия плана: установить по подтверждению владельца.\n'
  printf -- '- Задачи: ещё не начаты.\n- Блокеры: не оценены.\n- Следующий шаг: проверить готовность плана, среду и разрешённый объём.\n'
  printf '\n## История\n\n### %s — Подготовлена папка\n\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf '%s\n' "$snapshot"
  printf '\nСоздание папки не подтверждает согласование или завершение задач.\n'
} > "$state/progress.md"
# Marker записывается последним: частично созданная папка не принимается за готовую.
printf '2\n' > "$state/state-version"
printf '%s\n' "$state"

#!/usr/bin/env bash
# Выполняет переданные argv без eval и сохраняет отдельное свидетельство запуска.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
. "$script_dir/integrity.sh"
if [ "${1:-}" = --help ]; then
  printf 'Использование: bash capture-check.sh STATE МЕТКА -- КОМАНДА [АРГУМЕНТЫ...]\nЗапуск из нужной рабочей папки. Exit code команды сохраняется; ledger не меняется.\n'; exit 0
fi
[ "$#" -ge 4 ] && [ "$3" = -- ] || fail 'нужны STATE МЕТКА -- КОМАНДА [АРГУМЕНТЫ...]'
state_input=$1 label=$2
shift 3
root=$(repository)
[ -d "$state_input" ] && [ ! -L "$state_input" ] || fail 'нет обычной папки состояния'
state=$(physical_dir "$state_input")
validate_state "$state" "$root"
phase=${SDD_PHASE:-check}
suite=${SDD_SUITE:-default}
task=${SDD_TASK:-all}
[[ "$phase" =~ ^(check|red|mutation|experiment|baseline)$ && "$task" =~ ^(all|T-[0-9]+)$ && "$suite" =~ ^[a-zA-Z0-9._-]{1,80}$ ]] || fail 'Проверь SDD_PHASE, SDD_TASK и SDD_SUITE'
[[ "$label" != *$'\n'* && "$label" != *$'\r'* ]] || fail 'Метка должна занимать одну строку'
require mktemp; require tee
before=$(bash "$script_dir/snapshot.sh" "$root")
before_fp=$(printf '%s\n' "$before" | awk '$1=="fingerprint:" {print $2}')
# Ограничиваем только префикс имени файла, сохраняя полную метку в отчёте.
prefix=$(printf '%s' "$label" | LC_ALL=C tr -cs 'A-Za-z0-9._-' '-' | cut -c 1-40)
[ -n "$prefix" ] || prefix=check
run=$(mktemp -d "$state/checks/$prefix.XXXXXX")
printf '%s\n' "$root" > "$run/repo-root"
started=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
caller_dir=$(pwd -P)
printf '%s\n' "$before" > "$run/before.txt"
write_result() {
  {
    printf '# Результат проверки\n\n'
    printf 'label: %s\nstarted_utc: %s\ncwd: %s\n' "$label" "$started" "$caller_dir"
    if [ -n "${duration_ms:-}" ]; then printf 'duration_ms: %s\n' "$duration_ms"; fi
    printf 'phase: %s\nsuite: %s\ntask: %s\n' "$phase" "$suite" "$task"
    printf 'exit_code: %s\nbefore_fingerprint: %s\nafter_fingerprint: %s\n' "$exit_code" "$before_fp" "$after_fp"
    printf 'capture_status: %s\n\nКоманда (экранированные argv):\n\n```bash\n' "$capture_status"
    printf '%q ' "$@"; printf '\n```\n\nВывод: output.log\n'
    printf '\nУспех команды не означает готовность задачи; ledger изменяет ведущий.\n'
  } > "$run/result.tmp"
  mv -- "$run/result.tmp" "$run/result.md"
}
exit_code=130 after_fp=unknown capture_status=interrupted
trap 'exit_code=130; capture_status=interrupted; write_result "$@"; exit 130' INT
trap 'exit_code=143; capture_status=interrupted; write_result "$@"; exit 143' TERM
set +e
start_tick=${EPOCHREALTIME:-}
"$@" 2>&1 | tee "$run/output.log" >/dev/null
pipeline=("${PIPESTATUS[@]}")
end_tick=${EPOCHREALTIME:-}
set -e
duration_ms=
if [[ "$start_tick" =~ ^[0-9]+[.,][0-9]{6}$ && "$end_tick" =~ ^[0-9]+[.,][0-9]{6}$ ]]; then
  duration_ms=$(( (${end_tick//[.,]/} - ${start_tick//[.,]/}) / 1000 ))
  if [ "$duration_ms" -lt 0 ]; then duration_ms=; fi
fi
exit_code=${pipeline[0]}
capture_status=recorded
if [ "${pipeline[1]}" -ne 0 ]; then capture_status=output-write-failed; fi
if after=$(bash "$script_dir/snapshot.sh" "$root"); then
  printf '%s\n' "$after" > "$run/after.txt"
  after_fp=$(printf '%s\n' "$after" | awk '$1=="fingerprint:" {print $2}')
else
  after_fp=unknown; capture_status=snapshot-failed
fi
write_result "$@"
if [ "$capture_status" = recorded ]; then
  seal_files "$run" repo-root before.txt after.txt result.md output.log
  printf '1\n' > "$run/capture-complete"
fi
trap - INT TERM
printf 'Завершено: %s · %s · exit %s\n' "$task" "$suite" "$exit_code"
if [ "$exit_code" -ne 0 ]; then tail -n 8 "$run/output.log" | cut -c 1-200; fi
printf '\nОтчёт проверки: %s/result.md\n' "$run"
if [ "$capture_status" != recorded ] && [ "$exit_code" -eq 0 ]; then
  printf 'Свидетельство неполно: %s\n' "$capture_status" >&2
  exit 2
fi
exit "$exit_code"

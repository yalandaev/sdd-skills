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
proof_basis=''
if [ "$(cat "$state/sdd-mode")" = safe ] && { [ -e "$state/obligations.json" ] || [ -L "$state/obligations.json" ]; }; then
  regular_file "$state/obligations.json"
  require node
  proof_basis=$(git hash-object --no-filters -- "$state/obligations.json")
  # Проверяем и сами входы, в том числе игнорируемые Git локальные адаптеры.
  node "$script_dir/proof.mjs" verify-inputs "$state"
  [[ "${SDD_ENV:-}" =~ ^[a-zA-Z0-9._-]{0,80}$ ]] || fail 'SDD_ENV должен быть коротким именем профиля без секретов'
  [[ "${SDD_SUITE:-}" =~ ^[a-zA-Z0-9._-]{0,80}$ ]] || fail 'SDD_SUITE должен быть коротким именем набора'
  [[ "${SDD_PHASE:-check}" =~ ^(check|red|mutation|baseline|experiment)$ ]] || fail 'Недопустимый SDD_PHASE'
  [[ "$label" != *$'\n'* && "$label" != *$'\r'* ]] || fail 'Метка должна занимать одну строку'
fi
require mktemp; require tee
before=$(bash "$script_dir/snapshot.sh" "$root" "$state")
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
    if [ -n "$proof_basis" ]; then
      printf 'proof_basis: %s\nproof_env: %s\n' "$proof_basis" "${SDD_ENV:-unknown}"
      printf 'proof_suite: %s\nproof_phase: %s\n' "${SDD_SUITE:-auto}" "${SDD_PHASE:-check}"
    fi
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
"$@" 2>&1 | tee "$run/output.log"
pipeline=("${PIPESTATUS[@]}")
set -e
exit_code=${pipeline[0]}
capture_status=recorded
if [ "${pipeline[1]}" -ne 0 ]; then capture_status=output-write-failed; fi
if after=$(bash "$script_dir/snapshot.sh" "$root" "$state"); then
  printf '%s\n' "$after" > "$run/after.txt"
  after_fp=$(printf '%s\n' "$after" | awk '$1=="fingerprint:" {print $2}')
else
  after_fp=unknown; capture_status=snapshot-failed
fi
if [ -n "$proof_basis" ] && { [ -L "$state/obligations.json" ] || [ ! -f "$state/obligations.json" ] ||
    [ "$proof_basis" != "$(git hash-object --no-filters -- "$state/obligations.json")" ] ||
    ! node "$script_dir/proof.mjs" verify-inputs "$state"; }; then
  capture_status=obligations-changed
fi
write_result "$@"
if [ "$capture_status" = recorded ]; then
  seal_files "$run" repo-root before.txt after.txt result.md output.log
  printf '1\n' > "$run/capture-complete"
fi
trap - INT TERM
printf '\nОтчёт проверки: %s/result.md\n' "$run"
if [ "$capture_status" != recorded ] && [ "$exit_code" -eq 0 ]; then
  printf 'Свидетельство неполно: %s\n' "$capture_status" >&2
  exit 2
fi
exit "$exit_code"

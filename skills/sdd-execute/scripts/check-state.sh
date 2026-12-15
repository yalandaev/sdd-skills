#!/usr/bin/env bash
# Читающая проверка явных оснований. Ни статусов готовности, ни нового ledger.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
. "$script_dir/integrity.sh"
if [ "${1:-}" = --help ]; then
  printf '%s\n' 'Использование: bash check-state.sh STATE [--task T-001] [--review REVIEW.DIFF] [--current] [--check RESULT.MD]... [--report REPORT.MD]...' \
    'Без --review проверки сравниваются с текущей копией; с --review — с выбранным пакетом.' \
    '--current дополнительно требует совпадения выбранного пакета с текущей копией.' \
    '--diagnostic запускает полный fsck. С --task проверяется только выбранная задача.' \
    '--packages проверяет последние опубликованные пакеты задач для общей сверки.' \
    'Exit 0: технически согласованы только перечисленные основания; готовность оценивает ведущий.'
  exit 0
fi
[ "$#" -ge 1 ] || fail 'нужен STATE; см. --help'
state_input=$1; shift
task='' review='' current=false packages=false local_only=false diagnostic=false
checks=() reports=()
while [ "$#" -gt 0 ]; do
  option=$1; shift
  case "$option" in
    --diagnostic) diagnostic=true ;;
    --current) current=true ;;
    --packages) packages=true ;;
    --task|--review|--check|--report)
      [ "$#" -gt 0 ] && [ -n "$1" ] || fail "нужен аргумент $option"
      case "$option" in
        --task) [ -z "$task" ] || fail 'повтор --task'; task=$1 ;;
        --review) [ -z "$review" ] || fail 'повтор --review'; review=$1 ;;
        --check) checks+=("$1") ;;
        --report) reports+=("$1") ;;
      esac
      shift ;;
    *) fail "неизвестный параметр: $option" ;;
  esac
done
[ -z "$task" ] || [[ "$task" =~ ^T-[0-9]+$ ]] || fail 'ожидается ID T-001'
[ -z "$review" ] || [ -n "$task" ] || fail '--review требует --task'
[ "$current" = false ] || [ -n "$review" ] || fail '--current требует --review'
if [ -n "$task" ] && [ "$packages" = false ]; then local_only=true; fi
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_OPTIONAL_LOCKS=0
root=$(repository)
[ -d "$state_input" ] && [ ! -L "$state_input" ] || fail 'нет обычной папки состояния'
state=$(physical_dir "$state_input")
validate_state "$state" "$root"
[ ! -e "$state/review-lock" ] && [ ! -L "$state/review-lock" ] || fail 'review-lock: снимки ещё записываются или запись была прервана'
plan=$(resolve_plan "$root" "$(cat "$state/plan-path")")
plan_hash=$(git hash-object --no-filters -- "$plan")
initial_hash=$(cat "$state/plan-initial.hash")
[[ "$initial_hash" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || fail 'повреждён исходный hash плана'
plan_changed=no
[ "$initial_hash" = "$plan_hash" ] || plan_changed=yes
store="$state/review-store.git"
incomplete=0 baselines=0 full_checked=false
store_git() {
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0 \
    git --git-dir="$store" --work-tree="$root" -c core.quotepath=false \
      -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null "$@"
}
if [ -e "$store" ] || [ -L "$store" ]; then
  safe_directory "$store" "$store"
  regular_file "$store/store-version"
  [ "$(cat "$store/store-version")" = 1 ] || fail 'неизвестный формат хранилища'
  # Проверяются также достижимые blob/subtree; наличие корневого tree недостаточно.
  if [ "$diagnostic" = true ] || { [ "$local_only" = false ] && [ -z "$task" ] && [ "$packages" = false ]; } || ! command -v node >/dev/null; then
    full_checked=true
    store_git fsck --full --no-reflogs --no-dangling >/dev/null || fail 'повреждено хранилище снимков'
  fi
fi
roots=()
field() {
  local file=$1 key=$2
  awk -v key="$key" 'index($0,key ": ")==1 {n++; value=substr($0,length(key)+3)} END {if(n!=1 || value=="") exit 2; print value}' "$file" || fail "нет единственного $key в $file"
}
checkpoint() {
  local dir=$1 kind=$2 id=$3 name value members
  safe_directory "$dir" "$dir"
  regular_file "$dir/complete"
  [ "$(cat "$dir/complete")" = 1 ] || fail "снимок не завершён: $dir"
  for name in repo-root head fingerprint worktree-tree index-tree plan.hash plan.md brief.md; do regular_file "$dir/$name"; done
  [ "$(cat "$dir/repo-root")" = "$root" ] || fail 'снимок другой рабочей копии'
  for name in fingerprint worktree-tree index-tree plan.hash; do
    value=$(cat "$dir/$name")
    [[ "$value" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || fail "неверный $name: $dir"
  done
  value=$(cat "$dir/head")
  [ "$value" = unborn ] || [[ "$value" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || fail 'неверный head'
  [ "$(git hash-object --no-filters -- "$dir/plan.md")" = "$(cat "$dir/plan.hash")" ] || fail 'сохранённый план не соответствует plan.hash'
  value=$(bash "$script_dir/task-brief.sh" "$dir/plan.md" "$id") || fail 'задача отсутствует/дублируется в сохранённом плане'
  [ "$value" = "$(cat "$dir/brief.md")" ] || fail 'brief не соответствует сохранённому плану'
  roots+=("$(cat "$dir/worktree-tree")" "$(cat "$dir/index-tree")")
  if [ "$kind" = review ]; then regular_file "$dir/previous-package"; fi
  members=()
  while IFS= read -r name; do members+=("$name"); done < <(checkpoint_members "$dir" "$kind")
  verify_files "$dir" "${members[@]}"
}
shopt -s nullglob
for task_dir in "$state/tasks/"*; do
  if [ "$local_only" = true ] && [ "${task_dir##*/}" != "$task" ]; then continue; fi
  safe_directory "$task_dir" "$task_dir"
  id=${task_dir##*/}
  [[ "$id" =~ ^T-[0-9]+$ ]] || fail 'неверная папка задачи'
  if [ -e "$task_dir/baseline" ] || [ -L "$task_dir/baseline" ]; then
    checkpoint "$task_dir/baseline" baseline "$id"
    baselines=$((baselines + 1))
    if [ "$packages" = true ] && [ -e "$task_dir/last-review" ]; then
      regular_file "$task_dir/last-review"
      latest=$(cat "$task_dir/last-review")
      [[ "$latest" =~ ^review\.[A-Za-z0-9]+$ ]] || fail 'неверный указатель последнего ревью'
      checkpoint "$task_dir/$latest" review "$id"
      printf 'package: %s %s\n' "$id" "$latest"
    fi
  fi
  for candidate in "$task_dir/"review.* "$task_dir/".baseline.*; do
    safe_directory "$candidate" "$candidate"
    if [ ! -f "$candidate/complete" ]; then incomplete=$((incomplete + 1)); fi
  done
done
if [ -n "$task" ]; then
  safe_directory "$state/tasks/$task" "$state/tasks/$task"
  [ -d "$state/tasks/$task/baseline" ] || fail 'нет baseline выбранной задачи'
fi
selected='current'
if [ -n "$review" ]; then
  regular_file "$review"
  [ "${review##*/}" = review.diff ] || fail 'ожидается review.diff'
  review_dir=$(physical_dir "$(dirname -- "$review")")
  [ "${review_dir%/*}" = "$state/tasks/$task" ] || fail 'пакет принадлежит другой задаче/состоянию'
  [[ "${review_dir##*/}" =~ ^review\.[A-Za-z0-9]+$ ]] || fail 'неверное имя пакета'
  checkpoint "$review_dir" review "$task"
  selected=$review_dir
  basis_head=$(cat "$review_dir/head")
  basis_fp=$(cat "$review_dir/fingerprint")
  for pair in 'head head' 'fingerprint fingerprint' 'worktree_tree worktree-tree' 'index_tree index-tree'; do
    read -r key name <<< "$pair"
    [ "$(field "$review_dir/review.diff" "$key")" = "$(cat "$review_dir/$name")" ] || fail 'метаданные review.diff расходятся со снимком'
  done
  for pair in 'base_head head' 'base_fingerprint fingerprint' 'base_tree worktree-tree'; do
    read -r key name <<< "$pair"
    [ "$(field "$review_dir/review.diff" "$key")" = "$(cat "$state/tasks/$task/baseline/$name")" ] || fail 'пакет ссылается на другую базу'
  done
  previous=$(field "$review_dir/review.diff" previous_package)
  if [ "$previous" != none ]; then
    [[ "$previous" =~ ^review\.[A-Za-z0-9]+$ ]] && [ "$previous" != "${review_dir##*/}" ] || fail 'неверная предыдущая версия'
    checkpoint "$state/tasks/$task/$previous" review "$task"
  fi
fi
if [ "${#roots[@]}" -gt 0 ]; then
  if [ "$full_checked" = false ] && command -v node >/dev/null; then
    node "$script_dir/inspection.mjs" trees "$store" "${roots[@]}" || fail 'повреждено хранилище снимков'
  else
    for oid in "${roots[@]}"; do store_git cat-file -e "$oid^{tree}" || fail "нет дерева $oid"; done
  fi
fi
if [ -z "$review" ] || [ "$current" = true ]; then
  current_snapshot=$(bash "$script_dir/snapshot.sh" "$root")
  current_fp=$(printf '%s\n' "$current_snapshot" | awk '$1=="fingerprint:" {print $2}')
  current_head=$(printf '%s\n' "$current_snapshot" | awk '$1=="head:" {print $2}')
  if [ -n "$review" ]; then
    [ "$current_fp" = "$basis_fp" ] && [ "$current_head" = "$basis_head" ] &&
      [ "$plan_hash" = "$(cat "$review_dir/plan.hash")" ] || fail 'выбранный пакет не соответствует текущей версии'
  else basis_fp=$current_fp; basis_head=$current_head; fi
fi
for report in "${reports[@]}"; do
  regular_file "$report"
  report_dir=$(physical_dir "$(dirname -- "$report")")
  case "$report_dir/" in "$state/reports/"*) ;; *) fail 'отчёт должен находиться в reports этого состояния' ;; esac
  [ -s "$report" ] || fail 'выбранный отчёт пуст'
done
for check in "${checks[@]}"; do
  regular_file "$check"
  [ "${check##*/}" = result.md ] || fail 'ожидается checks/ИМЯ/result.md'
  check_dir=$(physical_dir "$(dirname -- "$check")")
  [ "${check_dir%/*}" = "$state/checks" ] || fail 'проверка принадлежит другому состоянию'
  for name in result.md output.log before.txt after.txt; do regular_file "$check_dir/$name"; done
  regular_file "$check_dir/capture-complete"
  [ "$(cat "$check_dir/capture-complete")" = 1 ] || fail 'неполная запись проверки'
  verify_files "$check_dir" repo-root before.txt after.txt result.md output.log
  [ "$(cat "$check_dir/repo-root")" = "$root" ] || fail 'проверка другой рабочей копии'
  [ "$(field "$check" capture_status)" = recorded ] || fail 'свидетельство проверки неполно'
  [ "$(field "$check" exit_code)" = 0 ] || fail 'итоговая проверка завершилась ошибкой; RED передаётся отдельно'
  for phase in before after; do
    [ "$(field "$check" "${phase}_fingerprint")" = "$(field "$check_dir/$phase.txt" fingerprint)" ] || fail 'отчёт расходится со снимком проверки'
    [ "$(field "$check_dir/$phase.txt" fingerprint)" = "$basis_fp" ] &&
      [ "$(field "$check_dir/$phase.txt" head)" = "$basis_head" ] || fail "проверка другой версии или сама изменила исходники: $check_dir"
  done
done
if [ -n "${current_snapshot:-}" ]; then
  [ "$current_snapshot" = "$(bash "$script_dir/snapshot.sh" "$root")" ] || fail 'рабочая копия изменилась во время проверки состояния'
fi
printf 'basis_root: %s\n' "$root"
printf 'basis_head: %s\nbasis_fingerprint: %s\n' "$basis_head" "$basis_fp"
printf 'check_status: consistent\nbasis: %s\nplan_changed: %s\nbaselines: %s\nchecks: %s\nreports: %s\nincomplete_packages: %s\n' \
  "$selected" "$plan_changed" "$baselines" "${#checks[@]}" "${#reports[@]}" "$incomplete"
printf 'Проверены только выбранные технические основания. Готовность, смысл отчётов и согласования оценивает ведущий.\n'

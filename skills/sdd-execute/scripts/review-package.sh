#!/usr/bin/env bash
# Снимки содержимого и diff задачи; рабочий index и .git проекта не изменяются.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
. "$script_dir/integrity.sh"
if [ "${1:-}" = --help ]; then
  printf 'Использование: bash review-package.sh start|build STATE T-001 [ПРЕДЫДУЩИЙ_REVIEW.DIFF]\nstart — база до работы; build — путь нового review.diff. Четвёртый аргумент только для build.\n'
  exit 0
fi
[ "$#" -ge 3 ] && [ "$#" -le 4 ] || fail 'нужны start|build STATE T-001 [ПРЕДЫДУЩИЙ_REVIEW.DIFF]'
action=$1 state_input=$2 task=$3
previous_input=${4:-}
case "$action" in start|build) ;; *) fail 'ожидается start или build' ;; esac
[ "$action" = build ] || [ "$#" -eq 3 ] || fail 'предыдущий пакет задаётся только для build'
[[ "$task" =~ ^T-[0-9]+$ ]] || fail 'ожидается ID вида T-001'
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_OPTIONAL_LOCKS=0
root=$(repository)
[ -d "$state_input" ] && [ ! -L "$state_input" ] || fail 'нет обычной папки состояния'
state=$(physical_dir "$state_input")
validate_state "$state" "$root"
plan=$(resolve_plan "$root" "$(cat "$state/plan-path")")
brief=$(bash "$script_dir/task-brief.sh" "$plan" "$task")
task_dir="$state/tasks/$task"
base="$task_dir/baseline"
store="$state/review-store.git"
require mktemp; require cp

repo_git() { git -C "$root" "$@"; }
store_git() {
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0 \
  GIT_INDEX_FILE="${capture_index:-$store/unused-index}" \
    git --git-dir="$store" --work-tree="$root" -c core.quotepath=false \
      -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null "$@"
}
check_checkpoint() {
  local dir=$1 item kind
  local members=()
  safe_directory "$dir" "$dir"
  for item in complete repo-root head fingerprint worktree-tree index-tree plan.hash; do
    [ -f "$dir/$item" ] && [ ! -L "$dir/$item" ] || fail "неполный снимок: $dir/$item"
  done
  [ "$(cat "$dir/complete")" = 1 ] || fail 'снимок не завершён'
  [ "$(cat "$dir/repo-root")" = "$root" ] || fail 'снимок принадлежит другой рабочей копии'
  store_git cat-file -e "$(cat "$dir/worktree-tree")^{tree}"
  store_git cat-file -e "$(cat "$dir/index-tree")^{tree}"
  kind=review
  [ "${dir##*/}" != baseline ] || kind=baseline
  if [ "$kind" = review ]; then regular_file "$dir/previous-package"; fi
  while IFS= read -r item; do members+=("$item"); done < <(checkpoint_members "$dir" "$kind")
  verify_files "$dir" "${members[@]}"
}

if [ -e "$task_dir" ] || [ -L "$task_dir" ]; then safe_directory "$task_dir" "$task_dir"; fi
if [ "$action" = build ]; then
  [ -d "$base" ] || fail 'нет исходного снимка задачи; start выполняется до изменения кода'
fi
# Один координатор создаёт снимки; lock не блокирует редактор, поэтому записи
# в продукт должны быть остановлены на время вызова.
lock="$state/review-lock"
mkdir -- "$lock" 2>/dev/null || fail 'сборка пакета уже выполняется или осталась незавершённая блокировка review-lock'
trap 'rmdir -- "$lock"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -e "$store" ] || [ -L "$store" ]; then
  safe_directory "$store" "$store"
  [ -f "$store/store-version" ] && [ ! -L "$store/store-version" ] &&
    [ "$(cat "$store/store-version")" = 1 ] || fail 'неполное хранилище снимков'
else
  object_format=$(repo_git rev-parse --show-object-format)
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0 \
    git init --bare --quiet --template= --object-format="$object_format" "$store"
  mkdir -- "$store/info"
  # Самый приоритетный attributes-файл: сохраняем байты без clean-фильтров,
  # нормализации строк, ident и перекодирования, даже при изменении .gitattributes.
  printf '* -text -crlf -eol -filter -ident -working-tree-encoding !diff\n' > "$store/info/attributes"
  store_git config gc.auto 0
  printf '1\n' > "$store/store-version"
fi

if [ -d "$base" ]; then
  check_checkpoint "$base"
  if [ "$action" = start ]; then printf '%s\n' "$base"; exit 0; fi
fi
[ -d "$task_dir" ] || mkdir -- "$task_dir"
if [ "$action" = start ]; then
  run=$(mktemp -d "$task_dir/.baseline.XXXXXX")
else
  run=$(mktemp -d "$task_dir/review.XXXXXX")
fi
capture_index="$run/capture-index"
before=$(bash "$script_dir/snapshot.sh" "$root" "$state")
head=$(printf '%s\n' "$before" | awk '$1=="head:" {print $2}')
fingerprint=$(printf '%s\n' "$before" | awk '$1=="fingerprint:" {print $2}')
printf '%s\n' "$root" > "$run/repo-root"
printf '%s\n' "$head" > "$run/head"
printf '%s\n' "$fingerprint" > "$run/fingerprint"
repo_git hash-object --no-filters -- "$plan" > "$run/plan.hash"
cp -- "$plan" "$run/plan.md"
printf '%s\n' "$brief" > "$run/brief.md"

# Импортируем объекты текущего index одним потоком. NUL сохраняет необычные
# имена; при конфликтах и submodule нельзя выдавать частичный пакет за полный.
repo_git ls-files --stage -z -- . ':(top,exclude).sdd' > "$run/index-entries"
: > "$run/object-ids"
while IFS= read -r -d '' entry; do
  header=${entry%%$'\t'*}
  read -r mode oid stage <<< "$header"
  [ "$stage" = 0 ] || fail 'сначала разреши конфликты index'
  case "$mode" in 100644|100755|120000) ;; *) fail 'submodule/вложенный репозиторий требует отдельного пакета' ;; esac
  printf '%s\n' "$oid" >> "$run/object-ids"
done < "$run/index-entries"
if [ -s "$run/object-ids" ]; then
  repo_git pack-objects --stdout -q < "$run/object-ids" | store_git unpack-objects -q
fi
store_git read-tree --empty
store_git update-index -z --index-info < "$run/index-entries"
store_git write-tree > "$run/index-tree"

# Сначала база: ранее неотслеживаемый файл остаётся наблюдаемым, даже если
# в ходе задачи его добавили в .gitignore. Затем текущие tracked и новые файлы.
if [ -d "$base" ]; then store_git read-tree "$(cat "$base/worktree-tree")"; fi
store_git update-index -z --index-info < "$run/index-entries"
filemode=$(repo_git config --bool core.filemode || printf 'false')
symlinks=$(repo_git config --bool core.symlinks || printf 'true')
store_git ls-files -z > "$run/tracked-paths"
if [ -s "$run/tracked-paths" ]; then
  store_git -c core.filemode="$filemode" -c core.symlinks="$symlinks" add --update -- . ':(top,exclude).sdd'
fi
# Игнорирование определяет исходный репозиторий: его info/exclude и глобальные
# exclude-файлы не принадлежат отдельному хранилищу снимков.
repo_git ls-files --others --exclude-standard -z -- . ':(top,exclude).sdd' > "$run/untracked"
if [ -s "$run/untracked" ]; then
  store_git --literal-pathspecs -c core.filemode="$filemode" -c core.symlinks="$symlinks" add --force \
    --pathspec-from-file="$run/untracked" --pathspec-file-nul
fi
store_git ls-files --stage -z > "$run/worktree-entries"
while IFS= read -r -d '' entry; do
  case "$entry" in 160000*) fail 'обнаружен вложенный репозиторий; нужен отдельный пакет' ;; esac
done < "$run/worktree-entries"
store_git write-tree > "$run/worktree-tree"
after=$(bash "$script_dir/snapshot.sh" "$root" "$state")
[ "$before" = "$after" ] || fail 'рабочая копия изменилась во время снимка; повтори сборку без параллельных записей'

if [ "$action" = start ]; then
  store_git update-ref "refs/sdd/$task/baseline-worktree" "$(cat "$run/worktree-tree")"
  store_git update-ref "refs/sdd/$task/baseline-index" "$(cat "$run/index-tree")"
  seal_checkpoint "$run" baseline
  mv -- "$run" "$base"
  printf '%s\n' "$base"
  exit 0
fi

base_head=$(cat "$base/head")
if [ "$base_head" != unborn ]; then
  [ "$head" != unborn ] || fail 'история HEAD исчезла после начала задачи'
  repo_git merge-base --is-ancestor "$base_head" "$head" || fail 'HEAD не продолжает исходную историю задачи'
fi

diff_trees() {
  store_git diff --no-ext-diff --no-textconv --no-color --binary --full-index -U10 \
    --find-renames --src-prefix=a/ --dst-prefix=b/ "$1" "$2"
}
diff_trees "$(cat "$base/worktree-tree")" "$(cat "$run/worktree-tree")" > "$run/task.patch"
diff_trees "$(cat "$base/index-tree")" "$(cat "$run/index-tree")" > "$run/index.patch"
previous=''
if [ -n "$previous_input" ]; then
  [ -f "$previous_input" ] && [ ! -L "$previous_input" ] && [ "${previous_input##*/}" = review.diff ] || fail 'ожидается предыдущий review.diff'
  previous_dir=$(physical_dir "$(dirname -- "$previous_input")")
  [ "${previous_dir%/*}" = "$task_dir" ] || fail 'предыдущий пакет должен принадлежать этой задаче'
  previous=${previous_dir##*/}
elif [ -e "$task_dir/last-review" ] || [ -L "$task_dir/last-review" ]; then
  [ -f "$task_dir/last-review" ] && [ ! -L "$task_dir/last-review" ] || fail 'повреждён указатель последнего ревью'
  previous=$(cat "$task_dir/last-review")
fi
if [ -n "$previous" ]; then
  [[ "$previous" =~ ^review\.[A-Za-z0-9]+$ ]] || fail 'неверный путь последнего ревью'
  check_checkpoint "$task_dir/$previous"
  diff_trees "$(cat "$task_dir/$previous/worktree-tree")" "$(cat "$run/worktree-tree")" > "$run/fix.patch"
  diff_trees "$(cat "$task_dir/$previous/index-tree")" "$(cat "$run/index-tree")" > "$run/fix-index.patch"
fi
printf '%s\n' "${previous:-none}" > "$run/previous-package"
{
  printf '# Пакет ревью %s\n\n' "$task"
  printf 'base_head: %s\nhead: %s\nbase_fingerprint: %s\nfingerprint: %s\n' \
    "$base_head" "$head" "$(cat "$base/fingerprint")" "$fingerprint"
  printf 'base_tree: %s\nworktree_tree: %s\nindex_tree: %s\nstore: %s\n' \
    "$(cat "$base/worktree-tree")" "$(cat "$run/worktree-tree")" "$(cat "$run/index-tree")" "$store"
  printf 'previous_package: %s\n\n' "${previous:-none}"
  printf 'Сохранённые документы: brief.md и plan.md рядом с этим файлом.\n'
  printf 'task.patch — содержимое файлов; index.patch — изменения index, включая staged-only. Секции могут пересекаться.\n'
  printf 'Пустой diff не подтверждает готовность задачи. .sdd и новые игнорируемые файлы исключены.\n\n'
  printf '## Коммиты с начала задачи\n\n'
  if [ "$head" = unborn ]; then printf 'Коммитов нет.\n'
  elif [ "$base_head" = unborn ]; then repo_git log --oneline "$head"
  else repo_git log --oneline "$base_head..$head"; fi
  printf '\n## Изменённые файлы задачи\n\n'
  store_git diff --no-ext-diff --no-textconv --stat "$(cat "$base/worktree-tree")" "$(cat "$run/worktree-tree")"
  printf '\n## Полный diff задачи\n\n'; cat -- "$run/task.patch"
  printf '\n## Изменения index с начала задачи\n\n'; cat -- "$run/index.patch"
  if [ -n "$previous" ]; then
    printf '\n## Diff относительно предыдущего пакета\n\n'; cat -- "$run/fix.patch"
    printf '\n## Изменения index относительно предыдущего пакета\n\n'; cat -- "$run/fix-index.patch"
  fi
} > "$run/review.diff"
# Последняя проверка не позволяет опубликовать пакет для уже изменённой версии.
[ "$before" = "$(bash "$script_dir/snapshot.sh" "$root" "$state")" ] || fail 'версия изменилась при сборке пакета'
name=${run##*/}
store_git update-ref "refs/sdd/$task/$name-worktree" "$(cat "$run/worktree-tree")"
store_git update-ref "refs/sdd/$task/$name-index" "$(cat "$run/index-tree")"
seal_checkpoint "$run" review
printf '%s\n' "$name" > "$run/last-pointer"
mv -- "$run/last-pointer" "$task_dir/last-review"
printf '%s\n' "$run/review.diff"

#!/usr/bin/env bash
# Читающий снимок HEAD, index, рабочей копии и неигнорируемых новых файлов.
set -euo pipefail
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
. "$script_dir/common.sh"
if [ "${1:-}" = --help ]; then
  printf 'Использование: bash snapshot.sh [КАТАЛОГ_РЕПОЗИТОРИЯ [STATE]]\nПечатает head и fingerprint. При STATE учитываются входы safe, прочее в .sdd исключено.\n'; exit 0
fi
[ "$#" -le 2 ] || fail 'использование: snapshot.sh [КАТАЛОГ [STATE]]'
require git
root=$(repository "${1:-.}")
inputs=()
if [ "$#" -eq 2 ]; then
  state=$(physical_dir "$2")
  validate_state "$state" "$root"
  plan_id=$(cat "$state/plan-path")
  if private_plan "$plan_id"; then
    plan=$(resolve_plan "$root" "$plan_id")
    inputs=("$plan" "${plan%/*}/spec.md" "$root/.sdd/local/GLOSSARY.md" "$root/.sdd/local/REQUIREMENTS.md")
  fi
fi
cd -- "$root"
head=$(git rev-parse --verify HEAD 2>/dev/null) || head=unborn
# Не позволяем Git обновлять index даже ради служебной статистики чтения.
export GIT_OPTIONAL_LOCKS=0
# Эти флаги скрывают изменения от git diff, поэтому такой снимок был бы ложным.
git ls-files -v -z -- . ':(top,exclude).sdd' |
  while IFS= read -r -d '' entry; do
    case "${entry:0:1}" in
      [a-z]|S) fail 'снимок не поддерживает assume-unchanged/skip-worktree; нужна отдельная фиксация файлов без изменения index' ;;
    esac
  done || exit $?
fingerprint=$(
  {
    printf 'sdd-snapshot-v1\0%s\0' "$head"
    for input in "${inputs[@]}"; do
      printf 'private\0%s\0' "${input#"$root"/}"
      [ ! -L "$input" ] || fail "ссылка вместо локального документа: $input"
      if [ -e "$input" ]; then
        [ -f "$input" ] || fail "необычный локальный документ: $input"
        git hash-object --no-filters -- "$input" || exit $?
      else printf 'missing\n'; fi
    done
    printf 'index\0'
    git diff --cached --binary --full-index --no-ext-diff --no-textconv -- . ':(top,exclude).sdd' || exit $?
    printf '\0worktree\0'
    git diff --binary --full-index --no-ext-diff --no-textconv -- . ':(top,exclude).sdd' || exit $?
    printf '\0untracked\0'
    # NUL-разделители сохраняют пробелы, переводы строк и кириллицу в именах.
    git ls-files --others --exclude-standard -z -- . ':(top,exclude).sdd' |
      if command -v node >/dev/null; then
        node "$script_dir/inspection.mjs" untracked
      else
      while IFS= read -r -d '' file; do
        printf '%s\0' "$file"
        if [ -L "$file" ]; then
          printf 'symlink\0'; readlink -- "$file" || exit $?
        elif [ -f "$file" ]; then
          git hash-object --no-filters -- "$file" || exit $?
        else
          fail "новый файл исчез во время снимка: $file"
        fi
        printf '\0'
      done || exit $?
      fi
  } | git hash-object --stdin
) || exit $?
printf 'head: %s\nfingerprint: %s\n' "$head" "$fingerprint"

#!/usr/bin/env bash
# Контроль случайной потери/правки свидетельств; не подпись и не оценка качества.
regular_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || fail "нет обычного файла: $1"
}
file_manifest() {
  local dir=$1 name digest
  shift
  if command -v node >/dev/null && [ -f "$script_dir/inspection.mjs" ]; then
    node "$script_dir/inspection.mjs" manifest "$dir" "$@"
    return $?
  fi
  for name in "$@"; do
    regular_file "$dir/$name"
    digest=$(git hash-object --no-filters -- "$dir/$name") || return
    printf '%s\t%s\n' "$digest" "$name"
  done
}
seal_files() {
  local dir=$1
  shift
  file_manifest "$dir" "$@" > "$dir/integrity.tmp"
  mv -- "$dir/integrity.tmp" "$dir/integrity.tsv"
}
verify_files() {
  local dir=$1 expected
  shift
  regular_file "$dir/integrity.tsv"
  expected=$(file_manifest "$dir" "$@") || return
  [ "$expected" = "$(cat "$dir/integrity.tsv")" ] || fail "нарушена целостность: $dir"
}
checkpoint_members() {
  printf '%s\n' repo-root head fingerprint worktree-tree index-tree plan.hash plan.md brief.md
  if [ "$2" = review ]; then
    printf '%s\n' task.patch index.patch review.diff previous-package
    if [ "$(cat "$1/previous-package")" != none ]; then printf '%s\n' fix.patch fix-index.patch; fi
  fi
}
seal_checkpoint() {
  local dir=$1 kind=$2 name
  local members=()
  while IFS= read -r name; do members+=("$name"); done < <(checkpoint_members "$dir" "$kind")
  seal_files "$dir" "${members[@]}"
  # Публикуется последним, после записи всех файлов и манифеста.
  printf '1\n' > "$dir/complete"
}

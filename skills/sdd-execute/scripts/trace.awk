# Поддерживаемый фрагмент описан в shared/references/modes.md. Смысл проверяет рецензент.
function bad(msg) { print msg > "/dev/stderr"; errors++ }
function clean(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
function finish() {
  if (!scenario) return
  if (!variants || !seenThen) bad("Неполный сценарий: " scenario)
  scenario = ""; outline = examples = variants = seenThen = 0
}
function row(    k) {
  k = scenario "/" ++variants
  expected[k] = tags
  ordered[++n] = k
}
FNR == 1 { file++; finish(); fence = "" }
{ sub(/\r$/, ""); line = clean($0) }
/^[ \t]*```/ {
  if (fence) { finish(); fence = "" }
  else fence = (line == "```gherkin" ? "gherkin" : "other")
  next
}
file == 1 && !fence && line ~ /^\|[ \t]*(FT|QA)-[0-9]+[ \t]*[`|]/ {
  split(line, cell, /\|/); split(clean(cell[2]), a, /[ \t]+/)
  if (a[1] in req) bad("Дублируется " a[1])
  req[a[1]] = 1
}
file == 1 && !fence && line ~ /^Снято `/ {
  split(line, target, /`/)
  labelRemoved = "case-remove-" ++removed
  if (known[labelRemoved]++ || !target[2]) bad("Проверь снятие: " line)
  k = labelRemoved "/1"
  expected[k] = "Снято " target[2]
  ordered[++n] = k
  next
}
file == 1 && fence == "gherkin" {
  if (line ~ /^@/) {
    finish()
    num = split(line, a, /[ \t]+/)
    for (i=1; i<=num; i++) {
      if (a[i] ~ /^@(FT|QA)-[0-9]+$/) {
        id = substr(a[i],2); used[id] = 1
        pending = pending (pending ? ", " : "") id
      }
      if (a[i] ~ /^@case-[A-Za-z0-9_-]+$/) {
        if (label) bad("У сценария больше одного тега @case-…")
        label = substr(a[i],2)
      }
    }
  } else if (line ~ /^Scenario( Outline)?:/) {
    finish()
    scenario = label ? label : "scenario-" (sc+1)
    sc++
    if (known[scenario]++ || !pending) bad("Неоднозначный сценарий или нет FT/QA: " scenario)
    tags = pending; pending = label = ""
    outline = (line ~ /^Scenario Outline:/)
    if (!outline) row()
  } else if (line ~ /^Then[ \t]/) seenThen = 1
  else if (outline && line ~ /^Examples:/) examples = 1
  else if (examples && line ~ /^\|/) {
    if (examples > 1) row()
    examples++
  }
  next
}
file == 2 && !fence {
  if (line ~ /^### T-[0-9]+[ \t]/) task[$2] = 1
  while (match(line, /@case-[A-Za-z0-9_-]+/)) {
    planned[substr(line,RSTART+1,RLENGTH-1)] = 1
    line = substr(line,RSTART+RLENGTH)
  }
}
file == 3 && !fence {
  if (line ~ /^spec-hash:/ && (line != "spec-hash: " digest || pinned++)) bad("Проверь spec-hash")
  if (line ~ /^plan-hash:/ && (line != "plan-hash: " plan || plannedHash++)) bad("Проверь plan-hash")
  if (line ~ /^version: [^ \t-]/ && line != "version: —") version++
  if (line ~ /^\|[ \t]*(case-|scenario-)/) {
    fields = split(line, cell, /\|/)
    for(i=2;i<=7;i++) cell[i]=clean(cell[i])
    k=cell[2]
    if (!(k in expected) || actual[k]++) bad("Лишний или повторный вариант: " k)
    if (fields != 8 || cell[3] != expected[k] || !(cell[4] in task) || cell[7] != "подтверждён") bad("Проверь требования, задачу и исход: " k)
    for (i=5;i<=6;i++) if (cell[i] ~ /^(—|-|)$/) bad("Нет реализации или свидетельства: " k)
  }
}
END {
  finish()
  if (!n || pending) bad("Нет вариантов приёмки или остались теги без сценария")
  for (id in req) if (!(id in used)) bad("Нет приёмки: " id)
  for (id in used) if (!(id in req)) bad("Неизвестное требование: " id)
  if (count >= 2) {
    for (id in known) if (!(id in planned)) bad("Нужен тег @case-… в спеке и плане: " id)
    for (id in planned) if (!(id in known)) bad("Нет такого сценария: " id)
  }
  if (count == 3) {
    if (!pinned || !plannedHash || version != 1) bad("Нужны совпадающие spec-hash и plan-hash и версия реализации")
    for (k in expected) if (!(k in actual)) bad("Нет результата: " k)
  }
  if (errors) exit 2
  if (count == 3) { print "variants: " n; exit }
  print "spec-hash: " digest
  if (count >= 2) print "plan-hash: " plan
  print "version: —\n"
  print "| Вариант | Требования | Задача | Реализация | Проверка и наблюдение | Итог |"
  print "|---|---|---|---|---|---|"
  for (i=1; i<=n; i++) print "| " ordered[i] " | " expected[ordered[i]] " | — | — | — | не проверен |"
}

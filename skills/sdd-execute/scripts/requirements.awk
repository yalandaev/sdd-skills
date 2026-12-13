# Строка хранится только у владельца. Текущие редакции определяются связями замены.
function clean(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
function bad(s) { print s > "/dev/stderr"; errors++ }
function visit(id,    i) {
  if (color[id]==1) { bad("Цикл замен: " id); return }
  if (color[id]==2) return
  color[id]=1
  for(i=1;i<=num[id];i++) visit(parent[id,i])
  color[id]=2
}
function show(id,    link,title) {
  if (mode=="safe") title="Требует сверки · " status[id]
  else title=(pending[id] ? "Согласовано" : (isBase[id] ? "Исходное" : "Реализовано"))
  link="[" id "](" path[id] ")"
  if (mode=="strict" && !pending[id] && !isBase[id]) link=link " · [итог](" folder[id] "/trace.md)"
  print "| " title " | " key[id] " | " body[id] " | " link " |"
}
FNR==1 {
  split(FILENAME,parts,"/"); change=parts[length(parts)-1]
  dir=substr(FILENAME,1,length(FILENAME)-8)
  state=""; fence=0; headers=0
}
{ sub(/\r$/,""); line=clean($0) }
/^[ \t]*```/ { fence=!fence; next }
fence { next }
/^Статус: / {
  headers++
  state=clean(substr($0,length("Статус: ")+1)); sub(/\.$/,"",state)
  next
}
state=="черновик" { next }
state!="согласовано" && state!="реализовано" && state!="исходное правило" {
  if (mode=="strict" && line ~ /^\|[ \t]*(FT|QA)-[0-9]+[ \t]+`/) bad("Отсутствует или неизвестен статус: " FILENAME)
  next
}
line ~ /^\|[ \t]*(FT|QA)-[0-9]+[ \t]*[`|]/ {
  sub(/^\|/,"",line); sep=index(line,"|")
  field=clean(substr(line,1,sep-1))
  split(field,a,/[ \t]+/); id=change "/" a[1]
  if (id in key) bad("Повтор редакции: " id)
  if (a[2] && a[2] !~ /^`[A-Za-z0-9][A-Za-z0-9_.-]*`$/) bad("Неверный ключ: " id)
  if (mode=="strict") {
    if (!a[2]) { missing[change]=id; next }
    if (a[3] || headers!=1) bad("Неоднозначная редакция: " id)
    keyed[change]=1
  }
  key[id]=(a[2] ? a[2] : id)
  status[id]=state; pending[id]=(state=="согласовано"); isBase[id]=(state=="исходное правило")
  path[id]=FILENAME; folder[id]=dir; order[++n]=id
  text=clean(substr(line,sep+1)); sub(/[ \t]*\|$/,"",text)
  if (!text) bad("Пустое требование: " id)
  # Локальные ссылки раскрываем через исходную спеку.
  gsub(/\]\(#/, "](" FILENAME "#", text)
  gsub(/\]\(\.\.\//, "](" dir "/../", text)
  body[id]=text
}
mode=="strict" && (line ~ /^(FT|QA)-[0-9]+ заменяет `/ || line ~ /^Снято `/) {
  split(line, token, /`/); split(line, name, /[ \t]+/)
  from=change "/" name[1]; to=token[2]
  if (name[1]!="Снято") pending[from]=(state=="согласовано")
  if (name[1]=="Снято") {
    from=change "/-"; removal[from]=1; pending[from]=(state=="согласовано")
    if (pending[from]) retiring[to]=FILENAME
  }
  parent[from,++num[from]]=to
  if (to in owner && owner[to]!=change) bad("Конкурирующие замены: " to)
  owner[to]=change
  if (!pending[from]) retired[to]=1
}
END {
  for (change in missing) {
    if (keyed[change]) bad("Пропущен ключ: " missing[change])
    else print "Вне реестра, нет ключей: " change > "/dev/stderr"
  }
  if (!n) bad("Нет согласованных редакций для сводки")
  for (id in num) {
    if (!(id in key) && !removal[id]) bad("Неизвестный преемник: " id)
    for (j=1;j<=num[id];j++) {
      prev=parent[id,j]
      if (!(prev in key) || pending[prev]) bad("Нет действующего основания: " prev)
    }
    visit(id)
  }
  for (i=1;i<=n;i++) {
    id=order[i]
    if (retired[id] || mode=="safe") continue
    if (!pending[id] && active[key[id]]++) bad("Две действующие редакции: " key[id])
    if (pending[id] && proposed[key[id]]++) bad("Две предложенные редакции: " key[id])
  }
  for (i=1;i<=n;i++) {
    id=order[i]
    if (pending[id] && active[key[id]] && !num[id]) bad("Нет ссылки на заменяемую редакцию: " id)
  }
  if (errors) exit 2
  print (mode=="safe" ? "# Личная история требований\n\nСверь с текущими кодом, тестами и решениями команды." : "# Реестр требований проекта\n\nТолько учтённые правила. Согласованные изменения ещё не действуют.")
  print "\n| Состояние | Ключ | Правило | Источник |"
  print "|---|---|---|---|"
  for(i=1;i<=n;i++) if (!retired[order[i]] && !pending[order[i]]) show(order[i])
  for(i=1;i<=n;i++) if (pending[order[i]]) show(order[i])
  for(i=1;i<=n;i++) {
    id=order[i]
    if (id in retiring) print "| Согласовано снятие | " key[id] " | Снять " id " | [решение](" retiring[id] ") |"
  }
}

// Узкий формат SDD. Не угадываем неизвестные ссылки и потерянные варианты.
import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(value).digest('hex');
export function need(value, message) { if (!value) throw new Error(message); }

export function expand(template,params) {
  const result=template.replace(/\{([^{}]+)\}/g,(_,name)=>{
    need(Object.hasOwn(params,name),'Нет параметра '+name);
    return params[name];
  });
  need(result.trim() && !/[\r\n]/.test(result),'Проверь значение '+template);
  return result;
}

function lines(text, includeGherkin = false) {
  let fence = '', gherkin = false;
  const result = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const marker = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (!fence && marker) {
      fence = marker[1];
      gherkin = marker[2].trim().toLowerCase() === 'gherkin';
    } else if (fence && line.startsWith(fence) && !line.replaceAll(fence[0],'')) {
      if (gherkin && includeGherkin) result.push({ line: '', end: true });
      fence = ''; gherkin = false;
    } else if (!fence || (gherkin && includeGherkin)) result.push({ line, gherkin });
  }
  need(!fence, 'Незакрытый блок Markdown');
  return result;
}

const cells = line => line.slice(1, -1).split(/(?<!\\)\|/).map(x => x.trim().replaceAll('\\|','|'));
const names = line => [...line.matchAll(/<([^<>]+)>/g)].map(m => m[1]);
const byId = (a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function readSpec(spec) {
  const rules = new Map(), cases = new Map(), items = new Map();
  let current, tags = [], examples;
  function add(params) {
    const {label, refs, steps, inputs} = current;
    const keys = Object.keys(params).sort();
    const input = keys.filter(k => inputs.has(k));
    // Не используем номер строки. Изменение результата при том же входе меняет основание.
    const address = (input.length ? input : keys).map(k => k + '=' + params[k]).join(',');
    const id = address ? label + '[' + address + ']' : label;
    need(!items.has(id), 'Повтор варианта ' + id);
    const effects=steps.slice(steps.findIndex(s=>/^Then\s/.test(s)))
      .filter(s=>/^(Then|And|But|\*)\s/.test(s));
    items.set(id, {id, label, rules:refs, params, condition:hash(steps.join('\n')), effects, expected:{}});
  }
  function finish() {
    if (!current) return;
    need(current.then, 'Нет Then у ' + current.label);
    if (!current.outline) add({});
    else need(examples?.rows, 'Нет строк Examples у ' + current.label);
    current = examples = undefined;
  }
  for (const {line,gherkin,end} of lines(spec,true)) {
    if (end) {
      finish();
      need(!tags.length, 'Теги без сценария ' + tags.join(' '));
      continue;
    }
    if (!gherkin) {
      const row = line.match(/^\|\s*((?:FT|QA)-\d+)(?=\s|\|)/);
      if (row) {
        need(!rules.has(row[1]),'Повтор ' + row[1]);
        need(line.endsWith('|') && cells(line)[1], 'Нет текста ' + row[1]);
        rules.set(row[1],hash(line));
      }
      continue;
    }
    if (line.startsWith('@')) {
      finish();
      tags.push(...line.split(/\s+/));
    } else if (/^Scenario( Outline)?:/.test(line)) {
      finish();
      const title = line.slice(line.indexOf(':')+1).trim();
      const refs = tags.filter(t=>/^@(FT|QA)-\d+$/.test(t)).map(t=>t.slice(1));
      const labels = tags.filter(t=>/^@case-[\w-]+$/.test(t));
      const label = labels[0]?.slice(1) ?? 'case-' + hash(title).slice(0,12);
      need(title && refs.length && labels.length <= 1 && !cases.has(label),'Проверь теги и уникальность ' + title);
      for (const ref of refs) need(rules.has(ref),'Неизвестное требование ' + ref);
      cases.set(label,labels.length ? null : title);
      current = {label, refs:[...new Set(refs)], steps:[], inputs:new Set(), outline:line.startsWith('Scenario Outline:')};
      tags = [];
    } else if (current && line && !line.startsWith('#')) {
      if (/^Examples:/.test(line)) {
        need(current.outline && current.then && (!examples || examples.rows),'Проверь Examples у ' + current.label);
        examples = {rows:0};
      } else if (examples) {
        need(line.startsWith('|') && line.endsWith('|'),'Проверь строку Examples ' + line);
        const row = cells(line);
        need(row.every(Boolean), 'Пустое значение Examples ' + line);
        if (!examples.header) {
          need(row.length === new Set(row).size && names(current.steps.join(' ')).every(k=>row.includes(k)),
            'Проверь заголовок Examples ' + line);
          examples.header = row;
        } else {
          need(row.length === examples.header.length, 'Проверь строку Examples ' + line);
          add(Object.fromEntries(examples.header.map((k,i)=>[k,row[i]])));
          examples.rows++;
        }
      } else {
        if (/^Then\s/.test(line)) current.then = true;
        if (!current.then) for (const name of names(line)) current.inputs.add(name);
        current.steps.push(line);
      }
    }
  }
  for (const ref of rules.keys()) need([...items.values()].some(i=>i.rules.includes(ref)), 'Нет приёмки ' + ref);
  return {rules,cases,items};
}

// Один маркер описывает наблюдения для одной ссылки на той же строке.
function declare(line,refs,targets) {
  const marker=line.match(/@expect\(([^()]*)\)/);
  const fields=[];
  if (!line.includes('@expect')) return fields;
  need(marker && line.split('@expect').length===2 && refs.size===1,'Нужна одна ссылка и один @expect(...) в строке '+line);
  for (const pair of marker[1].split(',')) {
    const parts=pair.trim().match(/^([\p{L}][\p{L}\d_.-]*)\s*=\s*(.+)$/u);
    need(parts && !['case','test'].includes(parts[1]),'Проверь имя и значение @expect '+pair);
    const [,key,value]=parts;
    fields.push(key);
    for (const item of targets) {
      need(!Object.hasOwn(item.expected,key),'Повтор ожидания '+item.id+' '+key);
      const actual=expand(value.trim(),item.params);
      need(actual && !/[{}]/.test(actual),'Проверь значение '+pair);
      item.expected[key]=actual;
    }
  }
  return fields;
}

function mentionsTitle(line,title) {
  const parts=line.startsWith('|') ? cells(line) : [line.replace(/^### T-\d+\s+(?:[—–-]\s+)?/,'')];
  return parts.some(part=>part===title || ['«'+title+'»','"'+title+'"','`'+title+'`'].some(q=>part.includes(q)));
}

export function obligations(spec,plan) {
  const {rules,cases,items} = readSpec(spec);
  const links = new Map(), tests = new Map(), tasks = new Map(), groups = new Map();
  let task;
  for (const {line} of lines(plan)) {
    if (/^#{1,3}\s/.test(line)) {
      task = line.match(/^### (T-\d+)(?:\s|$)/)?.[1];
      if (task) {
        need(!tasks.has(task),'Повтор задачи ' + task);
        tasks.set(task,[]);
      }
    }
    const refs = new Set([...line.matchAll(/@((?:case|check)-[\w-]+(?:\[[^\]]+\])?)/g)].map(m=>{
      need(line[m.index+m[0].length]!=='[','Проверь адрес варианта '+line);
      return m[1];
    }));
    for (const [label,title] of cases) if (title && mentionsTitle(line,title)) refs.add(label);
    const targets=new Set();
    for (const ref of refs) {
      if (/^check-[\w-]+$/.test(ref) && !items.has(ref))
        items.set(ref,{id:ref,label:ref,rules:[],params:{},effects:[],expected:{}});
      const selected=[...items.values()].filter(i=>i.id===ref || i.label===ref);
      need(selected.length,'Неизвестный сценарий или вариант ' + ref);
      for (const item of selected) {
        targets.add(item);
        if (!links.has(item.id)) links.set(item.id,new Set());
        if (task) links.get(item.id).add(task);
      }
    }
    const fields=declare(line,refs,targets);
    if (task) tasks.get(task).push(line);
    const name=line.startsWith('|') && refs.size ?
      cells(line)[0].replaceAll('`','').replace(/\s+\(параметризованный\)$/i,'').trim() : null;
    for (const item of targets) {
      if (name) {
        if (!tests.has(name)) tests.set(name,new Set());
        tests.get(name).add(item.id);
      }
      if (fields.length) {
        if (!groups.has(item.id)) groups.set(item.id,new Map());
        const byName=groups.get(item.id);
        if (!byName.has(name)) byName.set(name,[]);
        byName.get(name).push(...fields);
      }
    }
  }
  for (const [id,body] of tasks) {
    const words = new Set((body.join(' ').match(/[\p{L}\d_.-]+/gu) ?? []).map(w=>w.replace(/\.+$/,'')));
    for (const [test,refs] of tests) if (words.has(test)) {
      const labels=new Set([...refs].map(ref=>items.get(ref).label));
      if (labels.size>1) {
        need([...refs].some(ref=>links.get(ref).has(id)),'Неоднозначное имя '+test+' в '+id+' — укажи метку или полное имя проверки');
        continue;
      }
      for (const ref of refs) links.get(ref).add(id);
    }
  }
  need(items.size,'Нет приёмки и отдельных технических проверок');
  for (const item of items.values()) {
    item.tasks = [...(links.get(item.id) ?? [])].sort();
    item.checks = [...tests].filter(([,refs])=>refs.has(item.id)).map(([name])=>name).sort();
    // У одного теста все эффекты относятся к одному экземпляру операции.
    // Отдельные строки с разными именами разрешают независимые проверки.
    const byName=groups.get(item.id);
    if (byName) item.groups=item.checks.length<=1
      ? [{check:item.checks[0]??null, fields:Object.keys(item.expected)}]
      : [...byName].map(([check,fields])=>({check,fields}));
    need(item.tasks.length,'Нет задачи с проверкой для ' + item.id);
    if (item.effects.length>1) need(Object.keys(item.expected).length>=item.effects.length,
      'Не хватает @expect для '+item.id+' · '+item.effects.join(' · '));
  }
  for (const id of tasks.keys()) need([...links.values()].some(set=>set.has(id)), 'Нет основания для ' + id);
  return { rules:Object.fromEntries(rules), items:[...items.values()].sort(byId) };
}

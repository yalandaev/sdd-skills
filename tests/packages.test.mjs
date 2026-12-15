import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { obligations } from '../skills/sdd-execute/scripts/obligations.mjs';

const root = process.env.SDD_PLUGIN_ROOT
  ? path.resolve(process.env.SDD_PLUGIN_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requiredReferences = {
  'sdd-spec': ['process.md', 'document-checks.md', 'domains.md'],
  'sdd-plan': ['process.md', 'document-checks.md', 'testing.md', 'coverage.md', 'environment.md', 'domains.md'],
  'sdd-execute': ['process.md', 'testing.md', 'coverage.md', 'environment.md', 'review-protocol.md', 'domains.md'],
  'sdd-review': ['process.md', 'document-checks.md', 'testing.md', 'coverage.md', 'environment.md', 'review-protocol.md', 'domains.md'],
};
const shared = await files(path.join(root, 'shared'));

async function files(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await files(full));
    else { assert.ok(entry.isFile(), `Пакет должен быть переносим без symlink: ${full}`); result.push(full); }
  }
  return result;
}

for (const name of Object.keys(requiredReferences)) {
  test(`Переносимость, метаданные и ссылки ${name}`, async () => {
    const dir = path.join(root, 'skills', name);
    const skill = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
    const match = skill.match(/^---\nname: ([a-z0-9-]+)\ndescription: ("[^\n]+")\n---\n/);
    assert.ok(match, 'Ожидается frontmatter из name и quoted description');
    assert.equal(match[1], name);
    assert.ok(name.length <= 64);
    const description = JSON.parse(match[2]);
    assert.ok(description.length > 0 && description.length <= 1024);
    assert.ok(!/[<>]/.test(description));
    assert.ok(skill.split('\n').length < 500);
    assert.ok(!skill.includes('[TODO:'));
    const ui = await readFile(path.join(dir, 'agents/openai.yaml'), 'utf8');
    const short = ui.match(/short_description: ("[^\n]+")/);
    assert.ok(short);
    const length = JSON.parse(short[1]).length;
    assert.ok(length >= 25 && length <= 64);
    assert.ok(ui.includes(`$${name}`));
    const packaged = [...await files(dir), ...shared];
    const links = new Map();
    for (const file of packaged) {
      if (!file.endsWith('.md')) continue;
      const content = await readFile(file, 'utf8');
      const targets = [];
      for (const link of content.matchAll(/\]\(([^)]+)\)/g)) {
        const target = link[1];
        if (/^(https?:|#)/.test(target)) continue;
        assert.ok(!target.includes('\\'), `Windows-путь в ссылке: ${file}`);
        const resolved = path.resolve(path.dirname(file), target.split('#')[0]);
        assert.ok(resolved.startsWith(root + path.sep), `Ссылка вне плагина: ${file}: ${target}`);
        assert.ok((await stat(resolved)).isFile(), `Ссылка не на файл: ${target}`);
        targets.push(resolved);
      }
      links.set(file, targets);
    }
    for (const reference of requiredReferences[name]) {
      assert.ok(links.get(path.join(dir, 'SKILL.md')).includes(path.join(root, 'shared', 'references', reference)),
        `Общий материал недоступен напрямую: ${reference}`);
    }
    // Частные материалы и общие темы доступны через указатели скилла.
    const reachable = new Set();
    const pending = [path.join(dir, 'SKILL.md')];
    while (pending.length) {
      const file = pending.pop();
      if (reachable.has(file)) continue;
      reachable.add(file);
      pending.push(...(links.get(file) ?? []));
    }
    const needed = packaged.filter(file => !shared.includes(file) && (file.includes(`${path.sep}references${path.sep}`) || file.includes(`${path.sep}assets${path.sep}`)));
    needed.push(...shared.filter(file => path.basename(file).startsWith('domain-')));
    for (const file of needed) {
      assert.ok(reachable.has(file), `Материал недоступен по ссылкам скилла: ${file}`);
    }
  });
}

test('Общие материалы хранятся только в shared', async () => {
  const contents = new Map(await Promise.all(shared.map(async file => [(await readFile(file)).toString('base64'), file])));
  for (const file of await files(path.join(root, 'skills'))) {
    const duplicate = contents.get((await readFile(file)).toString('base64'));
    assert.ok(!duplicate, `Копия общего материала: ${file} = ${duplicate}`);
    const relative = path.relative(path.dirname(path.dirname(file)), file);
    if (relative.startsWith('references' + path.sep)) {
      assert.ok(!shared.some(source => path.basename(source) === path.basename(file)), `Локальная версия общего материала: ${file}`);
    }
  }
});

test('Каждый общий материал достижим из точки входа скилла', async () => {
  const pending = Object.keys(requiredReferences).map(name => path.join(root, 'skills', name, 'SKILL.md'));
  const reachable = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!file.endsWith('.md')) continue;
    for (const [, target] of (await readFile(file, 'utf8')).matchAll(/\]\(([^)]+)\)/g)) {
      if (!/^(https?:|#)/.test(target)) pending.push(path.resolve(path.dirname(file), target.split('#')[0]));
    }
  }
  for (const file of shared) assert.ok(reachable.has(file), `Общий материал недоступен: ${file}`);
});

test('Примеры показывают успешный путь до приёмки без дублирования', async () => {
  for (const [file, tag] of [
    ['shared/assets/examples/short-spec.md', '@case-cancel'],
    ['skills/sdd-spec/assets/examples/small-spec.md', '@case-save-label'],
  ]) {
    const spec = await readFile(path.join(root, file), 'utf8');
    const [intro, acceptance] = spec.split('## Как это работает')[1].split('## Как проверим');
    assert.match(intro, /```gherkin[\s\S]*Scenario:[\s\S]*Given [\s\S]*When [\s\S]*Then /);
    assert.ok(intro.includes(tag));
    assert.equal(spec.split(tag).length, 2);
    assert.doesNotMatch(intro, /@case-mixed|Scenario Outline:|Examples:/);
    const heading = intro.match(/^### (.+)$/m)[1].toLowerCase().replaceAll(' ', '-');
    assert.ok(acceptance.includes('(#' + heading + ')'));
    if (tag === '@case-cancel') assert.match(acceptance, /@case-mixed/);
  }
});

test('Тематическая памятка доступна скиллам, подробный разбор остаётся в документации', async () => {
  const read = file => readFile(path.join(root, file), 'utf8');
  const guide = await read('temporal-logic.md');
  const topics = [...guide.matchAll(/^### (\d+)\. /gm)].map(m => Number(m[1]));
  assert.deepEqual(topics, Array.from({length: 12}, (_, i) => i + 1));
  for (const file of ['README.md', 'how-it-works.md', 'changelog.md'])
    assert.ok((await read(file)).includes('](temporal-logic.md)'), file);
  const index = await read('shared/references/domains.md');
  assert.ok(index.includes('](domain-temporal.md)'));
  const entries = Object.keys(requiredReferences).map(name => 'skills/' + name + '/SKILL.md');
  for (const file of [...entries, 'shared/references/domains.md', 'shared/references/domain-temporal.md']) {
    const source = await read(file);
    assert.ok(!source.includes('temporal-logic.md'), file);
    if (entries.includes(file)) assert.ok(source.includes('/domain-temporal.md'), file);
  }
});

test('Пример из руководства проверяет два исхода гонки одним тестом без новых полей', async () => {
  const guide = await readFile(path.join(root, 'how-it-works.md'), 'utf8');
  const spec = guide.split('## Спецификация и два исхода гонки')[1].split('## План и критерии успеха')[0];
  const row = guide.split('\n').find(line => line.startsWith('| Race |'));
  assert.ok(row);
  const {items} = obligations(spec, row + '\n### T-001 — Отмена\nRace');
  assert.deepEqual(items.map(item => item.id).sort(), ['case-race[действие=отмена]', 'case-race[действие=отправка]'].sort());
  for (const item of items) {
    assert.deepEqual(item.tasks, ['T-001']);
    assert.deepEqual(item.checks, ['Race']);
    const cancel = item.params['действие'] === 'отмена';
    assert.deepEqual(item.expected, {first: item.params['действие'], reply: cancel ? 'отменено' : 'уже отправлено',
      stored: cancel ? 'отменено' : 'отправлено', providerCalls: cancel ? '0' : '1'});
  }
});

test('Версии и корни скиллов в манифестах согласованы', async () => {
  const readJson = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  const plugin = await readJson('plugin.json');
  for (const manifest of ['.codex-plugin/plugin.json', '.zcode-plugin/plugin.json']) {
    const actual = await readJson(manifest);
    assert.equal(actual.version, plugin.version);
    assert.equal(actual.skills, './skills/');
  }
  const marketplace = await readJson('marketplace.json');
  assert.equal(marketplace.plugins.find(entry => entry.name === plugin.name).version, plugin.version);
});

test('role entry points stay compact and refer to available helpers',async()=>{
  for(const name of Object.keys(requiredReferences)){
    const entry=await readFile(path.join(root,'skills',name,'SKILL.md'),'utf8');
    assert.ok(entry.length<3500,name);
  }
  const scripts=await readdir(path.join(root,'skills/sdd-execute/scripts'));
  for(const file of ['trace.mjs','capture-check.sh','review-package.sh'])assert.ok(scripts.includes(file));
  for(const file of ['mode.sh','proof.mjs','requirements.sh'])assert.ok(!scripts.includes(file));
});

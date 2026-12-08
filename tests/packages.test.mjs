import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copies, sync } from '../tools/sync-shared.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function files(dir) {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await files(full));
    else { assert.ok(entry.isFile(), `Пакет должен быть переносим без symlink: ${full}`); result.push(full); }
  }
  return result;
}

for (const name of Object.keys(copies)) {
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
    const packaged = await files(dir);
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
        assert.ok(resolved.startsWith(dir + path.sep), `Ссылка вне переносимого пакета: ${file}: ${target}`);
        assert.ok((await stat(resolved)).isFile(), `Ссылка не на файл: ${target}`);
        targets.push(resolved);
      }
      links.set(file, targets);
    }
    for (const reference of copies[name]) {
      assert.ok(links.get(path.join(dir, 'SKILL.md')).includes(path.join(dir, 'references', reference)),
        `Общий материал недоступен напрямую: ${reference}`);
    }
    // Условные материалы доступны через указатель; копия без ссылки бесполезна.
    const reachable = new Set();
    const pending = [path.join(dir, 'SKILL.md')];
    while (pending.length) {
      const file = pending.pop();
      if (reachable.has(file)) continue;
      reachable.add(file);
      pending.push(...(links.get(file) ?? []));
    }
    for (const file of packaged.filter(file => file.includes(`${path.sep}references${path.sep}`) || file.includes(`${path.sep}assets${path.sep}`))) {
      assert.ok(reachable.has(file), `Материал недоступен по ссылкам скилла: ${file}`);
    }
  });
}

test('Общие правила совпадают с единым источником', async () => { await sync(true); });

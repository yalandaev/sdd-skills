import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const copies = {
  'sdd-spec': ['process.md', 'document-checks.md', 'domains.md'],
  'sdd-plan': ['process.md', 'document-checks.md', 'testing.md', 'coverage.md', 'environment.md', 'domains.md'],
  'sdd-execute': ['process.md', 'testing.md', 'coverage.md', 'environment.md', 'review-protocol.md', 'domains.md'],
  'sdd-review': ['process.md', 'document-checks.md', 'testing.md', 'coverage.md', 'environment.md', 'review-protocol.md', 'domains.md'],
};

const domainReferences = (await readdir(path.join(root, 'shared/references')))
  .filter(name => name.startsWith('domain-') && name.endsWith('.md')).sort();
const exampleAssets = (await readdir(path.join(root, 'shared/assets/examples'))).sort();

export async function sync(check = false) {
  for (const [skill, names] of Object.entries(copies)) {
    const resources = [
      ...[...names, ...domainReferences].map(name => `references/${name}`),
      ...exampleAssets.map(name => `assets/examples/${name}`),
    ];
    for (const name of resources) {
      const source = await readFile(path.join(root, 'shared', name));
      const destination = path.join(root, 'skills', skill, name);
      if (check) {
        const actual = await readFile(destination);
        if (!source.equals(actual)) throw new Error(`Копия устарела: ${skill}/${name}`);
      } else {
        await mkdir(path.dirname(destination), { recursive: true });
        await writeFile(destination, source);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some(x => x !== '--check')) throw new Error('Использование: node tools/sync-shared.mjs [--check]');
  await sync(process.argv.includes('--check'));
  console.log(process.argv.includes('--check') ? 'Общие материалы совпадают.' : 'Общие материалы обновлены.');
}

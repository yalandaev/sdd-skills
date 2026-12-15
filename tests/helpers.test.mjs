import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  appendFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink,
  realpath, rm, symlink, writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// These integration tests exercise only disposable repositories owned by this
// process. No command uses the user's repository as its working directory.
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptsDir = path.join(projectRoot, 'skills', 'sdd-execute', 'scripts');
const isWindows = process.platform === 'win32';
const bash = isWindows ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const slug = 'feature-one';
const planRelative = `docs/sdd/${slug}/plan.md`;
const defaultPlan = '# Plan\n\n## Tasks\n\n### T-001 — Первая задача\n\nImplement one behavior.\n';

function bashPath(value) {
  if (!isWindows) return value;
  const normalized = value.replaceAll('\\', '/');
  return normalized.replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
}

function nativePath(value) {
  if (!isWindows) return value;
  return value.replace(/^\/([A-Za-z])\//, (_, drive) => `${drive.toUpperCase()}:/`);
}

function cleanEnvironment(configFile) {
  const result = Object.fromEntries(Object.entries(process.env).filter(([key]) => (
    !/^GIT_/i.test(key) && !/^(BASH_ENV|ENV|CDPATH)$/i.test(key)
  )));
  return {
    ...result,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: configFile.replaceAll('\\', '/'),
    GIT_TERMINAL_PROMPT: '0',
  };
}

function execute(fixture, argv, cwd = fixture.repo) {
  const result = spawnSync(bash, ['--noprofile', '--norc', ...argv], {
    cwd,
    env: fixture.env,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, `Subprocess terminated: ${result.signal}`);
  assert.ok(Number.isInteger(result.status), 'Subprocess must have an exit code');
  return result;
}

function assertSuccess(result) {
  assert.equal(result.status, 0, `Unexpected exit ${result.status}\n${result.stderr}\n${result.stdout}`);
}

function git(fixture, ...args) {
  const result = execute(fixture, ['-c', 'git "$@"', 'git-fixture', ...args]);
  assertSuccess(result);
  return result.stdout.trim();
}

function helper(fixture, script, args = [], cwd = fixture.repo) {
  return execute(fixture, [bashPath(path.join(scriptsDir, script)), ...args], cwd);
}

async function write(fixture, relative, contents) {
  const destination = path.join(fixture.repo, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, contents, 'utf8');
  return destination;
}

async function withRepository(run) {
  const temporaryRoot = await realpath(os.tmpdir());
  const ownedRoot = await mkdtemp(path.join(temporaryRoot, 'sdd helpers кириллица '));
  // Only this mkdtemp-created directory may be recursively removed.
  assert.equal(path.dirname(ownedRoot), temporaryRoot);
  try {
    const repo = path.join(ownedRoot, 'git проект with spaces');
    const configFile = path.join(ownedRoot, 'empty git config');
    await mkdir(repo);
    await writeFile(configFile, '');
    const fixture = {
      ownedRoot,
      repo,
      plan: path.join(repo, planRelative),
      state: path.join(repo, '.sdd', slug),
      env: cleanEnvironment(configFile),
    };
    git(fixture, 'init', '--quiet');
    git(fixture, 'config', 'core.autocrlf', 'false');
    git(fixture, 'config', 'core.filemode', 'false');
    await write(fixture, 'tracked file.txt', 'original tracked content\n');
    await write(fixture, planRelative, defaultPlan);
    git(fixture, 'add', '--', '.');
    git(fixture, '-c', 'user.name=SDD Helper Test', '-c', 'user.email=sdd-helper@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'fixture baseline');
    await run(fixture);
  } finally {
    await rm(ownedRoot, { recursive: true, force: true });
  }
}

function contractTest(name, requiredScripts, run) {
  test(name, { timeout: 360_000 }, async () => {
    // Missing commands must fail even tests expecting nonzero exit; otherwise
    // command-not-found would incorrectly look like successful validation.
    for (const script of requiredScripts) {
      assert.ok(existsSync(path.join(scriptsDir, script)),
        `initial missing implementation: skills/sdd-execute/scripts/${script}`);
    }
    await withRepository(run);
  });
}

async function tree(directory, excluded = new Set()) {
  const result = {};
  async function visit(current, relative = '') {
    const entries = (await readdir(current, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!relative && excluded.has(entry.name)) continue;
      const location = path.join(current, entry.name);
      const key = relative ? `${relative}/${entry.name}` : entry.name;
      const metadata = await lstat(location);
      if (metadata.isSymbolicLink()) {
        result[key] = { link: await readlink(location) };
      } else if (metadata.isDirectory()) {
        result[`${key}/`] = 'directory';
        await visit(location, key);
      } else {
        result[key] = (await readFile(location)).toString('base64');
      }
    }
  }
  await visit(directory);
  return result;
}

async function initialize(fixture, cwd = fixture.repo, plan = planRelative) {
  const result = helper(fixture, 'init-state.sh', [plan], cwd);
  assertSuccess(result);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, 'stdout must contain only the absolute state path');
  assert.match(lines[0], /^\//, 'state path must be absolute in Bash syntax');
  assert.equal(await realpath(nativePath(lines[0])), await realpath(fixture.state));
  return { state: fixture.state, output: result.stdout };
}

function keyValues(source) {
  const values = {};
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*]\s+)?([a-zA-Z][a-zA-Z0-9_ -]*):\s*(.*?)\s*$/);
    if (match) values[match[1].trim().toLowerCase().replaceAll(/[ -]/g, '_')] = match[2].replace(/^`|`$/g, '');
  }
  return values;
}

function snapshot(fixture, args = [], cwd = fixture.repo) {
  const result = helper(fixture, 'snapshot.sh', args, cwd);
  assertSuccess(result);
  const values = keyValues(result.stdout);
  assert.ok(values.head, 'snapshot must expose head: value');
  assert.ok(values.fingerprint, 'snapshot must expose fingerprint: value');
  return values;
}

function fingerprintFromReport(report, phase) {
  const values = keyValues(report);
  const direct = values[`${phase}_fingerprint`] ?? values[`fingerprint_${phase}`];
  if (direct) return direct;
  const section = report.match(new RegExp(`^#{1,6}\\s+${phase}\\s*$([\\s\\S]*?)(?=^#{1,6}\\s|$(?![\\s\\S]))`, 'im'));
  if (section) return keyValues(section[1]).fingerprint;
  return undefined;
}

async function checkRuns(state) {
  return (await readdir(path.join(state, 'checks'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
}

async function capture(fixture, state, label, command, cwd = fixture.repo) {
  const previous = await checkRuns(state);
  const result = helper(fixture, 'capture-check.sh', [bashPath(state), label, '--', ...command], cwd);
  const current = await checkRuns(state);
  assert.ok(previous.every(name => current.includes(name)), 'existing check results must remain');
  const created = current.filter(name => !previous.includes(name));
  assert.equal(created.length, 1, 'each invocation must create exactly one unique check directory');
  const directory = path.join(state, 'checks', created[0]);
  const output = await readFile(path.join(directory, 'output.log'), 'utf8');
  const report = await readFile(path.join(directory, 'result.md'), 'utf8');
  assert.equal(Number(keyValues(report).exit_code), result.status, 'report exit_code must match returned code');
  const before = fingerprintFromReport(report, 'before');
  const after = fingerprintFromReport(report, 'after');
  assert.ok(before, 'result.md must contain before fingerprint');
  assert.ok(after, 'result.md must contain after fingerprint');
  return { ...result, directory, output, report, before, after };
}

contractTest('init-state: creates isolated state, prints its absolute Bash path, and preserves ledger on repeated init',
  ['init-state.sh'], async fixture => {
    const first = await initialize(fixture);
    for (const name of ['checks', 'reports', 'tasks']) {
      assert.ok((await lstat(path.join(first.state, name))).isDirectory(), `${name} directory must exist`);
    }
    const storedPlan = (await readFile(path.join(first.state, 'plan-path'), 'utf8')).trim();
    const storedLocation = path.resolve(fixture.repo, nativePath(storedPlan));
    assert.equal(await realpath(storedLocation), await realpath(fixture.plan));
    const progress = path.join(first.state, 'progress.md');
    assert.ok((await readFile(progress, 'utf8')).trim(), 'initial progress ledger must be nonempty');
    await appendFile(progress, '\nUser ledger entry: keep this exact text.\n');
    const before = await tree(first.state);
    const second = await initialize(fixture);
    assert.equal(second.output, first.output);
    assert.deepEqual(await tree(second.state), before);
  });

contractTest('init-state: changed plan does not overwrite existing checksum or appended progress',
  ['init-state.sh'], async fixture => {
    const { state } = await initialize(fixture);
    await appendFile(path.join(state, 'progress.md'), '\nTask T-001 complete; evidence retained.\n');
    const before = await tree(state);
    await appendFile(fixture.plan, '\nUser changed the shared contract.\n');
    await initialize(fixture);
    // Preserve all existing persisted metadata, independent of checksum encoding
    // or marker filename. Reconciliation belongs to the coordinating agent.
    assert.deepEqual(await tree(state), before);
  });

contractTest('init-state: absolute plan path works from a nested directory with spaces and Cyrillic',
  ['init-state.sh'], async fixture => {
    const nested = path.join(fixture.repo, 'вложенная папка');
    await mkdir(nested);
    await initialize(fixture, nested, bashPath(fixture.plan));
  });

contractTest('init-state: refuses foreign state without its ownership marker and preserves it',
  ['init-state.sh'], async fixture => {
    await mkdir(fixture.state, { recursive: true });
    await writeFile(path.join(fixture.state, 'plan-path'), `${planRelative}\n`);
    await writeFile(path.join(fixture.state, 'progress.md'), 'Foreign state; do not overwrite.\n');
    const before = await tree(fixture.state);
    const result = helper(fixture, 'init-state.sh', [planRelative]);
    assert.notEqual(result.status, 0);
    assert.deepEqual(await tree(fixture.state), before);
  });

contractTest('init-state: refuses damaged existing state instead of silently adopting it',
  ['init-state.sh'], async fixture => {
    const { state } = await initialize(fixture);
    // This file is inside our mkdtemp-created fixture, never a user directory.
    await rm(path.join(state, 'plan-path'));
    const before = await tree(state);
    const result = helper(fixture, 'init-state.sh', [planRelative]);
    assert.notEqual(result.status, 0);
    assert.deepEqual(await tree(state), before);
  });

contractTest('init-state: refuses a symlink or Windows junction at .sdd without writing through it',
  ['init-state.sh'], async fixture => {
    const target = path.join(fixture.ownedRoot, 'external state target');
    await mkdir(target);
    await writeFile(path.join(target, 'sentinel.txt'), 'must remain untouched');
    await symlink(target, path.join(fixture.repo, '.sdd'), isWindows ? 'junction' : 'dir');
    const before = await tree(target);
    const result = helper(fixture, 'init-state.sh', [planRelative]);
    assert.notEqual(result.status, 0);
    assert.deepEqual(await tree(target), before);
    assert.ok((await lstat(path.join(fixture.repo, '.sdd'))).isSymbolicLink());
  });

contractTest('init-state: rejects a plan outside the Git project', ['init-state.sh'], async fixture => {
  const outside = path.join(fixture.ownedRoot, 'outside project', 'docs', 'sdd', slug, 'plan.md');
  await mkdir(path.dirname(outside), { recursive: true });
  await writeFile(outside, defaultPlan);
  const result = helper(fixture, 'init-state.sh', [bashPath(outside)]);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(path.join(fixture.repo, '.sdd')), false);
});

contractTest('init-state: requires an explicit change ID for a nonstandard plan path',
  ['init-state.sh'], async fixture => {
    await write(fixture, 'docs/other/plan.md', defaultPlan);
    const result = helper(fixture, 'init-state.sh', ['docs/other/plan.md']);
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(path.join(fixture.repo, '.sdd')), false);
  });

contractTest('custom plan: explicit change ID supports the full review and evidence cycle without moving documents',
  ['init-state.sh', 'review-package.sh', 'capture-check.sh', 'check-state.sh'], async fixture => {
    const relative = 'specs/payments/технический план.md';
    const plan = await write(fixture, relative, defaultPlan);
    fixture.state = path.join(fixture.repo, '.sdd', 'payments');
    const args = [bashPath(plan), '--change', 'payments'];
    const initialized = helper(fixture, 'init-state.sh', args, path.dirname(plan));
    assertSuccess(initialized);
    assert.equal(await realpath(nativePath(initialized.stdout.trim())), await realpath(fixture.state));
    assert.equal((await readFile(path.join(fixture.state, 'plan-path'), 'utf8')).trim(), relative);
    await appendFile(path.join(fixture.state, 'progress.md'), '\nKeep owner decisions.\n');
    const stateBefore = await tree(fixture.state);
    assertSuccess(helper(fixture, 'init-state.sh', args));
    assert.deepEqual(await tree(fixture.state), stateBefore);
    assertSuccess(helper(fixture, 'review-package.sh', ['start', bashPath(fixture.state), 'T-001']));
    await write(fixture, 'payment.txt', 'new task result\n');
    const check = await capture(fixture, fixture.state, 'GREEN', ['bash', '-c', 'exit 0']);
    const review = await buildReview(fixture);
    const report = path.join(fixture.state, 'reports', 'review.md');
    await writeFile(report, 'Reviewed T-001; no blockers.\n');
    assertSuccess(inspectState(fixture, [...selectedReview(review), '--current', '--check',
      bashPath(path.join(check.directory, 'result.md')), '--report', bashPath(report)]));
    assert.match(review.patch, /^\+new task result$/m);
    assert.equal(await readFile(plan, 'utf8'), defaultPlan);
    assert.equal(existsSync(path.join(fixture.repo, 'docs/sdd/payments/plan.md')), false);
    const beforeCollision = await tree(fixture.state);
    assert.notEqual(helper(fixture, 'init-state.sh', [planRelative, '--change', 'payments']).status, 0);
    assert.deepEqual(await tree(fixture.state), beforeCollision);
  });

contractTest('init-state: rejects unsafe change IDs and external or service-directory plans before writing state',
  ['init-state.sh'], async fixture => {
    for (const id of ['', '.', '..', '../escape', 'nested/id', 'nested\\id', 'line\nbreak']) {
      assert.notEqual(helper(fixture, 'init-state.sh', [planRelative, '--change', id]).status, 0, id);
      assert.equal(existsSync(path.join(fixture.repo, '.sdd')), false);
    }
    const outside = path.join(fixture.ownedRoot, 'outside.md');
    await writeFile(outside, defaultPlan);
    for (const plan of [bashPath(outside), '.git/description', '.GIT/description']) {
      assert.notEqual(helper(fixture, 'init-state.sh', [plan, '--change', 'safe']).status, 0, plan);
      assert.equal(existsSync(path.join(fixture.repo, '.sdd')), false);
    }
  });

contractTest('stored plan: check-state and review-package reject escaping and redirected paths without mutation',
  ['init-state.sh', 'check-state.sh', 'review-package.sh'], async fixture => {
    await initialize(fixture);
    const outside = path.join(fixture.ownedRoot, 'external plans');
    await mkdir(outside);
    await writeFile(path.join(outside, 'plan.md'), defaultPlan);
    await symlink(outside, path.join(fixture.repo, 'redirected'), isWindows ? 'junction' : 'dir');
    for (const relative of ['../external plans/plan.md', bashPath(fixture.plan), '.git/description',
      '.GIT/description', '.sdd/feature-one/progress.md', '.SDD/feature-one/progress.md', 'redirected/plan.md']) {
      await writeFile(path.join(fixture.state, 'plan-path'), `${relative}\n`);
      const before = await tree(fixture.repo);
      assert.notEqual(inspectState(fixture).status, 0, relative);
      assert.notEqual(helper(fixture, 'review-package.sh', ['start', bashPath(fixture.state), 'T-001']).status, 0, relative);
      assert.deepEqual(await tree(fixture.repo), before);
    }
  });

contractTest('task-brief: exact ID, CRLF, nested headings and headings inside both fence styles',
  ['task-brief.sh'], async fixture => {
    const wanted = [
      '### T-001 — Нужная задача',
      '',
      'Keep this description.',
      '#### Nested details',
      'Keep nested details.',
      '```markdown',
      '### T-001 — Not a real duplicate',
      '## Not a real boundary',
      '```',
      '~~~markdown',
      '### T-002 — Not the next task',
      '~~~',
      '',
    ].join('\n');
    const input = `# Plan\n### T-0010 — Prefix collision\nDO NOT INCLUDE PREFIX\n${wanted}### T-002 — Next task\nDO NOT INCLUDE NEXT\n`;
    await writeFile(fixture.plan, input.replaceAll('\n', '\r\n'));
    const result = helper(fixture, 'task-brief.sh', [bashPath(fixture.plan), 'T-001']);
    assertSuccess(result);
    assert.equal(result.stdout.replaceAll('\r\n', '\n').trimEnd(), wanted.trimEnd());
  });

for (const level of [1, 2, 3]) {
  contractTest(`task-brief: stops at the next level-${level} heading`, ['task-brief.sh'], async fixture => {
    const wanted = '### T-001 — Wanted\nkeep me\n#### Detail\nkeep detail\n';
    await writeFile(fixture.plan, `${wanted}${'#'.repeat(level)} Boundary\nnot part of task\n`);
    const result = helper(fixture, 'task-brief.sh', [planRelative, 'T-001']);
    assertSuccess(result);
    assert.equal(result.stdout.trimEnd(), wanted.trimEnd());
  });
}

contractTest('task-brief: missing ID returns nonzero and empty stdout even when T-0010 exists',
  ['task-brief.sh'], async fixture => {
    await writeFile(fixture.plan, '# Plan\n### T-0010 — Longer ID\nnot the requested task\n');
    const result = helper(fixture, 'task-brief.sh', [planRelative, 'T-001']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  });

contractTest('task-brief: duplicate IDs return nonzero without leaking a partial brief',
  ['task-brief.sh'], async fixture => {
    await writeFile(fixture.plan, '# Plan\n### T-001 — First\nfirst body\n### T-002 — Other\nother body\n### T-001 — Duplicate\nsecond body\n');
    const result = helper(fixture, 'task-brief.sh', [planRelative, 'T-001']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  });

contractTest('snapshot: stable head and fingerprint; optional repository path; no index or source mutation',
  ['snapshot.sh'], async fixture => {
    await write(fixture, 'tracked file.txt', 'unstaged edits\n');
    await write(fixture, 'new файл.txt', 'untracked content\n');
    const nested = path.join(fixture.repo, 'nested directory');
    await mkdir(nested);
    const expectedHead = git(fixture, 'rev-parse', 'HEAD');
    const index = path.join(fixture.repo, '.git', 'index');
    const originalIndex = await readFile(index);
    const originalIndexTime = (await lstat(index)).mtimeMs;
    const originalFiles = await tree(fixture.repo, new Set(['.git']));
    const first = snapshot(fixture);
    const second = snapshot(fixture, [bashPath(fixture.repo)], fixture.ownedRoot);
    const fromNested = snapshot(fixture, [], nested);
    assert.equal(first.head, expectedHead);
    assert.equal(second.head, expectedHead);
    assert.equal(fromNested.head, expectedHead);
    assert.equal(first.fingerprint, second.fingerprint);
    assert.equal(first.fingerprint, fromNested.fingerprint);
    assert.deepEqual(await readFile(index), originalIndex);
    assert.equal((await lstat(index)).mtimeMs, originalIndexTime);
    assert.deepEqual(await tree(fixture.repo, new Set(['.git'])), originalFiles);
  });

contractTest('snapshot: fingerprint changes with unstaged file content', ['snapshot.sh'], async fixture => {
  const before = snapshot(fixture);
  await write(fixture, 'tracked file.txt', 'first unstaged revision\n');
  const first = snapshot(fixture);
  await write(fixture, 'tracked file.txt', 'second unstaged revision\n');
  const second = snapshot(fixture);
  assert.notEqual(first.fingerprint, before.fingerprint);
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.equal(second.head, before.head);
});

contractTest('snapshot: fingerprint captures staged content and the index/worktree distinction',
  ['snapshot.sh'], async fixture => {
    await write(fixture, 'tracked file.txt', 'first staged revision\n');
    const unstaged = snapshot(fixture);
    git(fixture, 'add', '--', 'tracked file.txt');
    const staged = snapshot(fixture);
    assert.notEqual(staged.fingerprint, unstaged.fingerprint);
    await write(fixture, 'tracked file.txt', 'second staged revision\n');
    git(fixture, 'add', '--', 'tracked file.txt');
    const changed = snapshot(fixture);
    assert.notEqual(changed.fingerprint, staged.fingerprint);
    assert.equal(changed.head, staged.head);
  });

contractTest('snapshot: fingerprint includes untracked contents, not only filenames',
  ['snapshot.sh'], async fixture => {
    const before = snapshot(fixture);
    await write(fixture, 'untracked файл.txt', 'untracked revision one\n');
    const first = snapshot(fixture);
    await write(fixture, 'untracked файл.txt', 'untracked revision two\n');
    const second = snapshot(fixture);
    assert.notEqual(first.fingerprint, before.fingerprint);
    assert.notEqual(second.fingerprint, first.fingerprint);
  });

contractTest('snapshot: ignores .sdd content in both untracked files and index',
  ['snapshot.sh'], async fixture => {
    const before = snapshot(fixture);
    await write(fixture, '.sdd/local/progress.md', 'first progress\n');
    assert.equal(snapshot(fixture).fingerprint, before.fingerprint);
    await write(fixture, '.sdd/local/progress.md', 'second progress\n');
    await write(fixture, '.sdd/local/checks/run/output.log', 'new evidence\n');
    assert.equal(snapshot(fixture).fingerprint, before.fingerprint);
    git(fixture, 'add', '--', '.sdd');
    assert.equal(snapshot(fixture).fingerprint, before.fingerprint);
  });

contractTest('capture-check: preserves cwd and literal arguments, logs stdout/stderr, returns 7 then 0, keeps both same-label runs',
  ['init-state.sh', 'snapshot.sh', 'capture-check.sh'], async fixture => {
    const { state } = await initialize(fixture);
    const progressFile = path.join(state, 'progress.md');
    await appendFile(progressFile, '\nPreserve coordinator ledger exactly.\n');
    const originalProgress = await readFile(progressFile);
    const cwd = path.join(fixture.repo, 'рабочая папка with spaces');
    await mkdir(cwd);
    const literalArgs = ['two words', '$(printf unsafe > injected.txt)', 'semi;colon', '*', '"quoted"'];
    const program = 'console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1)}));console.error("stderr sentinel");process.exit(Number(process.argv[1]));';
    const before = snapshot(fixture).fingerprint;
    const first = await capture(fixture, state, 'same label',
      [bashPath(process.execPath), '-e', program, '7', ...literalArgs], cwd);
    assert.equal(first.status, 7);
    const payload = JSON.parse(first.output.split(/\r?\n/).find(line => line.startsWith('{')));
    assert.equal(await realpath(payload.cwd), await realpath(cwd));
    assert.deepEqual(payload.args, ['7', ...literalArgs]);
    assert.match(first.output, /stderr sentinel/);
    assert.equal(existsSync(path.join(cwd, 'injected.txt')), false);
    assert.equal(first.before, before);
    assert.equal(first.after, before);
    const preservedFirstRun = await tree(first.directory);
    const second = await capture(fixture, state, 'same label',
      [bashPath(process.execPath), '-e', program, '0', ...literalArgs], cwd);
    assert.equal(second.status, 0);
    const secondPayload = JSON.parse(second.output.split(/\r?\n/).find(line => line.startsWith('{')));
    assert.deepEqual(secondPayload.args, ['0', ...literalArgs]);
    assert.notEqual(first.directory, second.directory);
    assert.deepEqual(await tree(first.directory), preservedFirstRun);
    assert.equal((await checkRuns(state)).length, 2);
    assert.deepEqual(await readFile(progressFile), originalProgress);
    assert.equal(second.before, before);
    assert.equal(second.after, before);
  });

contractTest('capture-check: records different before/after fingerprints when command changes a tracked file',
  ['init-state.sh', 'snapshot.sh', 'capture-check.sh'], async fixture => {
    const { state } = await initialize(fixture);
    const progressFile = path.join(state, 'progress.md');
    const originalProgress = await readFile(progressFile);
    const before = snapshot(fixture).fingerprint;
    const program = 'require("node:fs").writeFileSync(process.argv[1],"changed by captured command\\n");console.log("file changed");';
    const result = await capture(fixture, state, 'mutating check',
      [bashPath(process.execPath), '-e', program, 'tracked file.txt']);
    assert.equal(result.status, 0);
    assert.equal(await readFile(path.join(fixture.repo, 'tracked file.txt'), 'utf8'), 'changed by captured command\n');
    assert.match(result.output, /file changed/);
    const after = snapshot(fixture).fingerprint;
    assert.notEqual(after, before);
    assert.equal(result.before, before);
    assert.equal(result.after, after);
    assert.deepEqual(await readFile(progressFile), originalProgress);
  });

contractTest('snapshot: propagates Git filter errors and capture does not run with an invalid starting snapshot',
  ['init-state.sh', 'snapshot.sh', 'capture-check.sh'], async fixture => {
    const { state } = await initialize(fixture);
    await write(fixture, 'filter-target.txt', 'baseline\n');
    git(fixture, 'add', '--', 'filter-target.txt');
    git(fixture, '-c', 'user.name=SDD Helper Test', '-c', 'user.email=sdd-helper@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'filter baseline');
    git(fixture, 'config', 'filter.reviewfail.clean', 'false');
    git(fixture, 'config', 'filter.reviewfail.required', 'true');
    await write(fixture, '.gitattributes', 'filter-target.txt filter=reviewfail\n');
    await write(fixture, 'filter-target.txt', 'dirty content\n');
    const result = helper(fixture, 'snapshot.sh');
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    const check = helper(fixture, 'capture-check.sh', [bashPath(state), 'invalid-snapshot', '--',
      bashPath(process.execPath), '-e', 'require("node:fs").writeFileSync("must-not-run.txt","ran")']);
    assert.notEqual(check.status, 0);
    assert.equal(existsSync(path.join(fixture.repo, 'must-not-run.txt')), false);
    assert.deepEqual(await checkRuns(state), []);
  });

for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  contractTest(`snapshot: refuses unsupported index flags ${flag} without changing index`,
    ['snapshot.sh'], async fixture => {
      git(fixture, 'update-index', flag, '--', 'tracked file.txt');
      await write(fixture, 'tracked file.txt', 'hidden worktree change\n');
      const index = await readFile(path.join(fixture.repo, '.git', 'index'));
      const result = helper(fixture, 'snapshot.sh');
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
      assert.deepEqual(await readFile(path.join(fixture.repo, '.git', 'index')), index);
    });
}

async function startReview(fixture) {
  await initialize(fixture);
  const result = helper(fixture, 'review-package.sh', ['start', bashPath(fixture.state), 'T-001']);
  assertSuccess(result);
  return nativePath(result.stdout.trim());
}

async function buildReview(fixture) {
  const result = helper(fixture, 'review-package.sh', ['build', bashPath(fixture.state), 'T-001']);
  assertSuccess(result);
  const file = nativePath(result.stdout.trim());
  return { file, directory: path.dirname(file), text: await readFile(file, 'utf8'),
    patch: await readFile(path.join(path.dirname(file), 'task.patch'), 'utf8'),
    indexPatch: await readFile(path.join(path.dirname(file), 'index.patch'), 'utf8') };
}

contractTest('review-package: isolates task delta from pre-existing staged, unstaged and untracked content without mutating Git or ledger',
  ['review-package.sh'], async fixture => {
    await write(fixture, 'tracked file.txt', 'user staged\n');
    git(fixture, 'add', '--', 'tracked file.txt');
    await write(fixture, 'tracked file.txt', 'user staged\nuser unstaged\n');
    await write(fixture, 'user note.txt', 'prior untracked\n');
    await initialize(fixture);
    const before = await tree(path.join(fixture.repo, '.git'));
    const progress = await readFile(path.join(fixture.state, 'progress.md'));
    await startReview(fixture);
    assert.deepEqual(await tree(path.join(fixture.repo, '.git')), before);
    await write(fixture, 'tracked file.txt', 'user staged\nuser unstaged\ntask change\n');
    await write(fixture, 'новый файл.txt', 'new task content\n');
    const review = await buildReview(fixture);
    assert.match(review.patch, /^\+task change$/m);
    assert.match(review.patch, /^\+new task content$/m);
    assert.doesNotMatch(review.patch, /^\+(user staged|user unstaged|prior untracked)$/m);
    assert.doesNotMatch(review.patch, /user note\.txt|\.sdd\//);
    assert.equal(review.indexPatch, '');
    assert.deepEqual(await tree(path.join(fixture.repo, '.git')), before);
    assert.deepEqual(await readFile(path.join(fixture.state, 'progress.md')), progress);
  });

contractTest('review-package: preserves staged-only changes even when worktree reverts to baseline',
  ['review-package.sh'], async fixture => {
    await startReview(fixture);
    await write(fixture, 'tracked file.txt', 'staged only\n');
    git(fixture, 'add', '--', 'tracked file.txt');
    await write(fixture, 'tracked file.txt', 'original tracked content\n');
    const review = await buildReview(fixture);
    assert.equal(review.patch, '');
    assert.match(review.indexPatch, /^\+staged only$/m);
    assert.match(review.text, /staged only/);
  });

contractTest('review-package: includes all task commits and later uncommitted changes',
  ['review-package.sh'], async fixture => {
    await startReview(fixture);
    for (const id of [1, 2]) {
      await write(fixture, `commit${id}.txt`, `committed ${id}\n`);
      git(fixture, 'add', '--', `commit${id}.txt`);
      git(fixture, '-c', 'user.name=SDD Test', '-c', 'user.email=sdd@example.invalid',
        'commit', '--quiet', '--no-gpg-sign', '-m', `task commit ${id}`);
    }
    await write(fixture, 'tail.txt', 'uncommitted tail\n');
    const review = await buildReview(fixture);
    for (const value of ['committed 1', 'committed 2', 'uncommitted tail']) assert.ok(review.patch.includes(`+${value}`));
    assert.match(review.text, /task commit 1/);
    assert.match(review.text, /task commit 2/);
  });

contractTest('review-package: repeated start preserves baseline and later review contains only fix delta in fix.patch',
  ['review-package.sh'], async fixture => {
    const base = await startReview(fixture);
    const originalBase = await tree(base);
    await write(fixture, 'task.txt', 'first implementation\n');
    const first = await buildReview(fixture);
    assert.equal(await startReview(fixture), base);
    assert.deepEqual(await tree(base), originalBase);
    await write(fixture, 'fix.txt', 'review fix\n');
    const second = await buildReview(fixture);
    assert.notEqual(first.file, second.file);
    assert.equal(await readFile(first.file, 'utf8'), first.text);
    assert.match(second.patch, /first implementation/);
    const fix = await readFile(path.join(second.directory, 'fix.patch'), 'utf8');
    assert.match(fix, /review fix/);
    assert.doesNotMatch(fix, /first implementation/);
  });

contractTest('review-package: handles deletion, rename, binary and ignored files',
  ['review-package.sh'], async fixture => {
    await write(fixture, '.gitignore', '*.cache\n');
    await write(fixture, 'remove.txt', 'to delete\n');
    await write(fixture, 'old.txt', 'rename content\n');
    git(fixture, 'add', '--', '.');
    git(fixture, '-c', 'user.name=SDD Test', '-c', 'user.email=sdd@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'fixture files');
    await startReview(fixture);
    await rm(path.join(fixture.repo, 'remove.txt'));
    git(fixture, 'mv', '--', 'old.txt', 'new name.txt');
    await writeFile(path.join(fixture.repo, 'asset.bin'), Buffer.from([0, 1, 2, 255]));
    await write(fixture, 'ignored.cache', 'excluded\n');
    const review = await buildReview(fixture);
    assert.match(review.patch, /deleted file mode/);
    assert.match(review.patch, /rename (from|to)/);
    assert.match(review.patch, /GIT binary patch/);
    assert.doesNotMatch(review.patch, /ignored.cache/);
  });

contractTest('review-package: continues tracking baseline untracked files after they become ignored',
  ['review-package.sh'], async fixture => {
    await write(fixture, 'note.txt', 'before\n');
    await startReview(fixture);
    await write(fixture, '.gitignore', 'note.txt\n');
    await write(fixture, 'note.txt', 'after\n');
    const review = await buildReview(fixture);
    assert.match(review.patch, /^\+after$/m);
    assert.match(review.patch, /^-before$/m);
  });

contractTest('review-package: refuses absent baseline and invalid task without manufacturing evidence',
  ['review-package.sh'], async fixture => {
    await initialize(fixture);
    for (const args of [['build', 'T-001'], ['start', 'T-999'], ['start', '../outside']]) {
      const result = helper(fixture, 'review-package.sh', [args[0], bashPath(fixture.state), args[1]]);
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
    }
    assert.deepEqual(await readdir(path.join(fixture.state, 'tasks')), []);
  });

contractTest('review-package: refuses hidden index flags and preserves existing baseline',
  ['review-package.sh'], async fixture => {
    const base = await startReview(fixture);
    const original = await tree(base);
    git(fixture, 'update-index', '--skip-worktree', '--', 'tracked file.txt');
    const result = helper(fixture, 'review-package.sh', ['build', bashPath(fixture.state), 'T-001']);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.deepEqual(await tree(base), original);
  });

contractTest('review-package: honors repository info/exclude for new files',
  ['review-package.sh'], async fixture => {
    await appendFile(path.join(fixture.repo, '.git', 'info', 'exclude'), '\nlocal-secret.txt\n');
    await startReview(fixture);
    await write(fixture, 'local-secret.txt', 'must remain excluded\n');
    await write(fixture, 'visible.txt', 'visible task change\n');
    const review = await buildReview(fixture);
    assert.match(review.patch, /visible task change/);
    assert.doesNotMatch(review.patch, /local-secret|must remain excluded/);
  });

contractTest('review-package: explicit re-review base survives an intermediate unreviewed package',
  ['review-package.sh'], async fixture => {
    await startReview(fixture);
    await write(fixture, 'task.txt', 'implementation\n');
    const reviewed = await buildReview(fixture);
    await write(fixture, 'fix1.txt', 'first fix\n');
    await buildReview(fixture);
    await write(fixture, 'fix2.txt', 'second fix\n');
    const result = helper(fixture, 'review-package.sh', ['build', bashPath(fixture.state), 'T-001', bashPath(reviewed.file)]);
    assertSuccess(result);
    const fix = await readFile(path.join(path.dirname(nativePath(result.stdout.trim())), 'fix.patch'), 'utf8');
    assert.match(fix, /first fix/);
    assert.match(fix, /second fix/);
    assert.doesNotMatch(fix, /implementation/);
  });

contractTest('review-package: supports unborn HEAD and keeps raw bytes despite text attributes',
  ['review-package.sh'], async fixture => {
    git(fixture, 'update-ref', '-d', 'HEAD');
    await write(fixture, '.gitattributes', '*.txt text eol=lf\n');
    await writeFile(path.join(fixture.repo, 'tracked file.txt'), Buffer.from('before\r\n'));
    const base = await startReview(fixture);
    await writeFile(path.join(fixture.repo, 'tracked file.txt'), Buffer.from('after\r\n'));
    const review = await buildReview(fixture);
    assert.match(review.text, /base_head: unborn/);
    const store = bashPath(path.join(fixture.state, 'review-store.git'));
    for (const [checkpoint, content] of [[base, 'before\r\n'], [review.directory, 'after\r\n']]) {
      const treeId = (await readFile(path.join(checkpoint, 'worktree-tree'), 'utf8')).trim();
      const saved = execute(fixture, ['-c', 'git --git-dir="$1" show "$2:tracked file.txt"', 'inspect', store, treeId]);
      assertSuccess(saved);
      assert.equal(saved.stdout, content);
    }
  });

contractTest('review-package: starts in a new repository with only untracked files and empty index',
  ['review-package.sh'], async fixture => {
    git(fixture, 'update-ref', '-d', 'HEAD');
    git(fixture, 'read-tree', '--empty');
    await startReview(fixture);
    await write(fixture, 'tracked file.txt', 'first task change\n');
    const review = await buildReview(fixture);
    assert.match(review.patch, /^\+first task change$/m);
    assert.equal(review.indexPatch, '');
  });

function inspectState(fixture, extra = []) {
  return helper(fixture, 'check-state.sh', [bashPath(fixture.state), ...extra]);
}

contractTest('check-state: rejects command evidence without its mandatory completion and integrity files',
  ['check-state.sh'], async fixture => {
    await initialize(fixture);
    const check = await capture(fixture, fixture.state, 'GREEN', ['bash', '-c', 'exit 0']);
    await rm(path.join(check.directory, 'capture-complete'));
    await rm(path.join(check.directory, 'integrity.tsv'));
    await rm(path.join(check.directory, 'repo-root'));
    const before = await tree(fixture.repo);
    const result = inspectState(fixture, ['--check', bashPath(path.join(check.directory, 'result.md'))]);
    assert.notEqual(result.status, 0, 'logs alone do not form a complete command record');
    assert.deepEqual(await tree(fixture.repo), before);
  });
function selectedReview(review) {
  return ['--task', 'T-001', '--review', bashPath(review.file)];
}

contractTest('check-state: rejects invalid completion markers in inspect, start and build',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const review = await buildReview(fixture);
    await writeFile(path.join(review.directory, 'complete'), 'invalid\n');
    assert.notEqual(inspectState(fixture, selectedReview(review)).status, 0);
    assert.notEqual(helper(fixture, 'review-package.sh', ['build', bashPath(fixture.state), 'T-001']).status, 0);
    await writeFile(path.join(review.directory, 'complete'), '1\n');
    await writeFile(path.join(fixture.state, 'tasks', 'T-001', 'baseline', 'complete'), 'invalid\n');
    assert.notEqual(helper(fixture, 'review-package.sh', ['start', bashPath(fixture.state), 'T-001']).status, 0);
  });

contractTest('check-state: validates selected evidence without changing any source, Git or state bytes',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    await write(fixture, 'new файл.txt', 'task result\n');
    const check = await capture(fixture, fixture.state, 'GREEN', ['bash', '-c', 'printf verified']);
    assertSuccess(check);
    const review = await buildReview(fixture);
    const report = await write(fixture, '.sdd/feature-one/reports/reviewer.md', 'Reviewed T-001; no blockers.\n');
    const before = await tree(fixture.repo);
    const result = inspectState(fixture, [...selectedReview(review), '--current', '--check', bashPath(path.join(check.directory, 'result.md')), '--report', bashPath(report)]);
    assertSuccess(result);
    assert.match(result.stdout, /check_status: consistent/);
    assert.match(result.stdout, /checks: 1/);
    assert.deepEqual(await tree(fixture.repo), before);
  });

contractTest('check-state: fresh state is valid but missing baseline, invalid options and absent selected reports fail',
  ['check-state.sh'], async fixture => {
    await initialize(fixture);
    assertSuccess(inspectState(fixture));
    for (const extra of [['--task', 'T-001'], ['--task', '../escape'], ['--current'], ['--bogus'], ['--report', bashPath(path.join(fixture.state, 'reports', 'absent.md'))]]) {
      assert.notEqual(inspectState(fixture, extra).status, 0, JSON.stringify(extra));
    }
  });

contractTest('check-state: historical reviewed evidence remains valid after later work; current comparison is explicit',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const check = await capture(fixture, fixture.state, 'first GREEN', ['bash', '-c', 'exit 0']);
    const reviewed = await buildReview(fixture);
    await write(fixture, 'later.txt', 'another version\n');
    const latest = await buildReview(fixture);
    const args = [...selectedReview(reviewed), '--check', bashPath(path.join(check.directory, 'result.md'))];
    assertSuccess(inspectState(fixture, args));
    assert.notEqual(inspectState(fixture, [...args, '--current']).status, 0);
    assertSuccess(inspectState(fixture, [...selectedReview(latest), '--current']));
  });

contractTest('check-state: detects changed snapshot documents, diffs and missing completion or integrity records',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const review = await buildReview(fixture);
    for (const name of ['plan.md', 'brief.md', 'task.patch', 'review.diff', 'integrity.tsv', 'complete']) {
      const target = path.join(review.directory, name);
      const original = await readFile(target);
      await writeFile(target, name === 'complete' || name === 'integrity.tsv' ? '' : Buffer.concat([original, Buffer.from('\nchanged\n')]));
      assert.notEqual(inspectState(fixture, selectedReview(review)).status, 0, name);
      await writeFile(target, original);
    }
    assertSuccess(inspectState(fixture, selectedReview(review)));
  });

contractTest('check-state: rejects failed, stale and self-modifying checks instead of treating logs as completion',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const stale = await capture(fixture, fixture.state, 'old', ['bash', '-c', 'exit 0']);
    await write(fixture, 'tracked file.txt', 'new behavior\n');
    const failed = await capture(fixture, fixture.state, 'failed', ['bash', '-c', 'exit 7']);
    const changed = await capture(fixture, fixture.state, 'changes source', ['bash', '-c', 'printf altered > "tracked file.txt"']);
    const review = await buildReview(fixture);
    for (const check of [stale, failed, changed]) {
      assert.notEqual(inspectState(fixture, [...selectedReview(review), '--check', bashPath(path.join(check.directory, 'result.md'))]).status, 0);
    }
  });

contractTest('check-state: rejects redirected paths, wrong task packages and altered check logs',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const check = await capture(fixture, fixture.state, 'GREEN', ['bash', '-c', 'exit 0']);
    const review = await buildReview(fixture);
    assert.notEqual(inspectState(fixture, ['--task', 'T-002', '--review', bashPath(review.file)]).status, 0);
    assert.notEqual(inspectState(fixture, ['--report', bashPath(fixture.plan)]).status, 0);
    await appendFile(path.join(check.directory, 'output.log'), 'altered output');
    assert.notEqual(inspectState(fixture, [...selectedReview(review), '--check', bashPath(path.join(check.directory, 'result.md'))]).status, 0);
    const old = await readFile(path.join(fixture.state, 'plan-path'));
    await writeFile(path.join(fixture.state, 'plan-path'), '../../outside.md\n');
    assert.notEqual(inspectState(fixture).status, 0);
    await writeFile(path.join(fixture.state, 'plan-path'), old);
  });

contractTest('check-state: missing saved Git objects are detected without changing the source repository',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const review = await buildReview(fixture);
    const oid = (await readFile(path.join(review.directory, 'worktree-tree'), 'utf8')).trim();
    const store = path.join(fixture.state, 'review-store.git');
    await rm(path.join(store, 'objects', oid.slice(0, 2), oid.slice(2)));
    const before = await tree(path.join(fixture.repo, '.git'));
    assert.notEqual(inspectState(fixture, selectedReview(review)).status, 0);
    assert.deepEqual(await tree(path.join(fixture.repo, '.git')), before);
  });

contractTest('check-state: requires the baseline manifest in inspect, start and build',
  ['check-state.sh'], async fixture => {
    const base = await startReview(fixture);
    await writeFile(path.join(base, 'complete'), '1\n');
    await rm(path.join(base, 'integrity.tsv'));
    const before = await tree(base);
    const result = inspectState(fixture, ['--task', 'T-001']);
    assert.notEqual(result.status, 0);
    assert.notEqual(helper(fixture, 'review-package.sh', ['start', bashPath(fixture.state), 'T-001']).status, 0);
    assert.notEqual(helper(fixture, 'review-package.sh', ['build', bashPath(fixture.state), 'T-001']).status, 0);
    assert.deepEqual(await tree(base), before);
  });

contractTest('check-state: changed plan does not erase progress; unfinished packages are never selected automatically',
  ['check-state.sh'], async fixture => {
    await startReview(fixture);
    const review = await buildReview(fixture);
    await appendFile(fixture.plan, '\nChanged plan rationale.\n');
    const partial = path.join(fixture.state, 'tasks', 'T-001', 'review.partial');
    await mkdir(partial);
    await writeFile(path.join(partial, 'review.diff'), 'incomplete');
    const result = inspectState(fixture);
    assertSuccess(result);
    assert.match(result.stdout, /plan_changed: yes/);
    assert.match(result.stdout, /incomplete_packages: 1/);
    assertSuccess(inspectState(fixture, selectedReview(review)));
    assert.notEqual(inspectState(fixture, ['--task', 'T-001', '--review', bashPath(path.join(partial, 'review.diff'))]).status, 0);
    await mkdir(path.join(fixture.state, 'review-lock'));
    assert.notEqual(inspectState(fixture).status, 0);
  });
contractTest('trace: compact summary, bound version, integrity and partial recovery',
  ['capture-check.sh','trace.mjs'],async f=>{
    const spec=['| FT-01 | Заказ |','```gherkin','@FT-01 @case-order','Scenario: Заказ','When создан','Then доступен','```'].join('\n');
    await write(f,'docs/sdd/'+slug+'/spec.md',spec);
    await write(f,planRelative,'| Order | @case-order |\n### T-001 — Первая\nOrder\n');
    await write(f,'order.cjs','require("node:test")("Order",()=>console.log("LONG".repeat(2000)));');
    await initialize(f);
    const trace=(...args)=>spawnSync(process.execPath,[path.join(scriptsDir,'trace.mjs'),args[0],planRelative,...args.slice(1)],
      {cwd:f.repo,env:f.env,encoding:'utf8',timeout:120_000});
    assertSuccess(trace('plan'));
    assert.match(trace('task','T-001').stdout,/case-order/);
    delete f.env.NODE_TEST_CONTEXT;
    f.env.SDD_PHASE='check'; f.env.SDD_TASK='T-001';
    const result=await capture(f,f.state,'order',['node','--test','--test-reporter=tap','order.cjs']);
    assertSuccess(result);
    assert.ok(result.output.includes('LONG'));
    assert.ok(!result.stdout.includes('LONG'));
    const summary=trace('check','T-001');
    assertSuccess(summary);
    assert.match(summary.stdout,/1\/1/);
    assert.ok(summary.stdout.length<200);
    const partial=path.join(f.state,'checks','interrupted');
    await mkdir(partial);
    await writeFile(path.join(partial,'result.md'),'capture_status: interrupted\nexit_code: 130\n');
    await initialize(f);
    assert.ok(existsSync(path.join(f.state,'interrupted','interrupted','result.md')));
    assertSuccess(trace('check'));
    const original=await readFile(path.join(f.repo,'order.cjs'));
    await appendFile(path.join(f.repo,'order.cjs'),'\n// changed');
    assert.equal(trace('check').status,1);
    await appendFile(path.join(result.directory,'output.log'),'ok 2 - fake');
    // Архивный лог не читается. На исходной версии его подмена блокирует зачёт.
    assert.equal(trace('check').status,1);
    await write(f,'order.cjs',original);
    assert.equal(trace('check').status,2);
  });

contractTest('CompatibleManifest', ['snapshot.sh'], async fixture => {
  const {blobId, manifest, verifyTrees} = await import('../skills/sdd-execute/scripts/inspection.mjs');
  const files = ['данные с пробелами', 'empty', 'nested/blob'];
  const contents = [Buffer.from([0, 0xff, 13, 10]), Buffer.alloc(0), Buffer.from('текст')];
  for (const [i,file] of files.entries()) await write(fixture,file,contents[i]);
  git(fixture,'add','--',files[0]);
  await rm(path.join(fixture.repo,'tracked file.txt'));
  const algorithm=git(fixture,'rev-parse','--show-object-format');
  const expected=files.map(file=>git(fixture,'hash-object','--no-filters','--',file)+'\t'+file+'\n').join('');
  assert.equal(manifest(fixture.repo,files,algorithm),expected);
  for(const type of ['sha1','sha256']){
    const dir=path.join(fixture.ownedRoot,type);
    git(fixture,'init','--object-format='+type,dir);
    for(const [i,file] of files.entries())
      assert.equal(blobId(contents[i],type),git(fixture,'-C',dir,'hash-object','--no-filters',path.join(fixture.repo,file)));
  }
  const redirect=path.join(fixture.repo,'alias');
  await symlink(path.join(fixture.repo,'nested'),redirect,'junction');
  const redirectAccepted=attempt(()=>manifest(fixture.repo,['alias/blob'],algorithm));
  assert.equal(redirectAccepted,false);
  await rm(redirect);
  const old=helper(fixture,'snapshot.sh');
  assertSuccess(old);
  const reference=execute(fixture,['-c',[
    '{ printf "sdd-snapshot-v1\\0%s\\0index\\0" "$(git rev-parse HEAD)"',
    'git diff --cached --binary --full-index --no-ext-diff --no-textconv',
    'printf "\\0worktree\\0"; git diff --binary --full-index --no-ext-diff --no-textconv',
    'printf "\\0untracked\\0"; git ls-files --others --exclude-standard -z | while IFS= read -r -d "" f; do',
    'printf "%s\\0" "$f"; git hash-object --no-filters -- "$f"; printf "\\0"; done; } | git hash-object --stdin'
  ].join('\n')]);
  assertSuccess(reference);
  const sameBytes=keyValues(old.stdout).fingerprint===reference.stdout.trim();
  assert.ok(sameBytes);
  const base=await startReview(fixture);
  const root=(await readFile(path.join(base,'worktree-tree'),'utf8')).trim();
  const store=path.join(fixture.state,'review-store.git');
  verifyTrees(store,[root]);
  const child=git(fixture,'--git-dir='+store,'rev-parse',root+':nested/blob');
  await rm(path.join(store,'objects',child.slice(0,2),child.slice(2)));
  const missingObjectAccepted=attempt(()=>verifyTrees(store,[root]));
  assert.equal(missingObjectAccepted,false);
  console.log('SDD-OBS '+JSON.stringify({case:'check-manifest',test:'CompatibleManifest',sameBytes,redirectAccepted,missingObjectAccepted}));
  function attempt(operation){
    try {operation(); return true;} catch(error){assert.match(error.message,/alias|blob|object|объект|ссылк/i); return false;}
  }
});

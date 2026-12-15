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
// Git Bash can take much longer when several worktrees run the suites at once.
const timeLimit = ms => ms * (process.env.SDD_SLOW_TESTS === '1' ? 3 : 1);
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
    timeout: timeLimit(30_000),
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
  test(name, { timeout: timeLimit(name.startsWith('safe:') ? 180_000 : 90_000) }, async () => {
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

contractTest('modes: safe documents are shared, evidence is local and the project registry is untouched',
  ['mode.sh', 'init-state.sh', 'requirements.sh'], async fixture => {
    const mode = (...args) => helper(fixture, 'mode.sh', args);
    assert.equal(mode().stdout.trim(), 'mode: safe');
    const before = await tree(fixture.repo);
    const paths = mode('paths', slug);
    assertSuccess(paths);
    assert.deepEqual(await tree(fixture.repo), before);
    assert.match(paths.stdout, /glossary: .*\/GLOSSARY\.md\nregistry: none\n/);
    assert.match(paths.stdout, /spec: .*\/docs\/sdd\/feature-one\/spec\.md/);
    assert.match(paths.stdout, /trace: .*\/\.sdd\/feature-one\/trace\.md/);
    assert.doesNotMatch(paths.stdout, /\/\.sdd\/local/);
    const shared = await write(fixture, 'REQUIREMENTS.md', 'handwritten');
    assertSuccess(mode('prepare', slug));
    assert.ok(!existsSync(fixture.state));
    assertSuccess(helper(fixture, 'init-state.sh', [planRelative]));
    assertSuccess(mode('prepare', slug));
    assert.notEqual(helper(fixture, 'requirements.sh', ['--write']).status, 0);
    assert.equal(await readFile(shared, 'utf8'), 'handwritten');
    await write(fixture, 'docs/sdd/feature-one/spec.md', 'Updated');
    await write(fixture, 'GLOSSARY.md', 'Shared');
    await write(fixture, '.sdd/feature-one/trace.md', 'private');
    const status = git(fixture, 'status', '--porcelain');
    assert.match(status, /docs\/sdd\/feature-one\/spec.md/);
    assert.match(status, /GLOSSARY.md/);
    assert.doesNotMatch(status, /\.sdd\//);
  });

contractTest('modes: private plans resume by explicit path without publication',
  ['mode.sh', 'init-state.sh', 'check-state.sh', 'capture-check.sh', 'requirements.sh'], async fixture => {
    const mode = (...args) => helper(fixture, 'mode.sh', args);
    assert.equal(mode().stdout.trim(), 'mode: safe');
    assert.notEqual(mode('set', 'other').status, 0);
    assert.notEqual(mode('prepare', '../escape').status, 0);
    const prepared = mode('prepare', slug);
    assertSuccess(prepared);
    assert.match(prepared.stdout, /docs\/sdd\/feature-one\/plan\.md/);
    const local = '.sdd/local/changes/' + slug;
    await write(fixture, local + '/plan.md', defaultPlan);
    const spec = await write(fixture, local + '/spec.md', 'Статус: согласовано.\n| FT-01 | Лимит 100 |\n');
    const glossary = await write(fixture, '.sdd/local/GLOSSARY.md', 'Глоссарий');
    await write(fixture, '.sdd/local/REQUIREMENTS.md', 'Legacy history');
    assert.notEqual(mode('prepare', slug).status, 0);
    assertSuccess(helper(fixture, 'init-state.sh', [local + '/plan.md']));
    assert.equal(git(fixture, 'status', '--porcelain'), '');
    assert.equal(await readFile(fixture.plan, 'utf8'), defaultPlan);
    const capture = helper(fixture, 'capture-check.sh', [bashPath(fixture.state), 'safe', '--', 'true']);
    assertSuccess(capture);
    const [run] = await readdir(path.join(fixture.state, 'checks'));
    const check = () => inspectState(fixture, ['--check', bashPath(path.join(fixture.state, 'checks', run, 'result.md'))]);
    assertSuccess(check());
    for (const file of [spec, glossary, path.join(fixture.repo, local, 'plan.md')]) {
      const was = await readFile(file);
      await appendFile(file, 'changed');
      assert.notEqual(check().status, 0);
      await writeFile(file, was);
    }
    assertSuccess(mode('set', 'strict'));
    assert.notEqual(inspectState(fixture).status, 0);
    assert.notEqual(mode('prepare', slug).status, 0);
    assertSuccess(mode('set', 'safe'));
    assertSuccess(check());
    assert.equal(git(fixture, 'status', '--porcelain'), '');
    git(fixture, 'add', '-f', '--', local + '/spec.md');
    assert.notEqual(inspectState(fixture).status, 0);
  });

contractTest('modes: local documents never go into tracked or redirected folders',
  ['mode.sh'], async fixture => {
    const prepare = () => helper(fixture, 'mode.sh', ['prepare', 'new']);
    assertSuccess(prepare());
    await write(fixture, '.sdd/local/changes/new/spec.md', 'Private');
    assertSuccess(helper(fixture, 'mode.sh', ['set', 'strict']));
    assert.notEqual(prepare().status, 0);
    assert.ok(!existsSync(path.join(fixture.repo, 'docs/sdd/new/spec.md')));
    assertSuccess(helper(fixture, 'mode.sh', ['set', 'safe']));
    await write(fixture, '.sdd/shared.md', 'tracked');
    git(fixture, 'add', '-f', '--', '.sdd/shared.md');
    assert.notEqual(prepare().status, 0);
    assert.equal(await readFile(path.join(fixture.repo, '.sdd/local/changes/new/spec.md'), 'utf8'), 'Private');
  });

contractTest('modes: strict keeps prior contract until verified, catches stale and partial traces',
  ['mode.sh', 'trace.sh', 'requirements.sh'], async fixture => {
    const registry = (...args) => helper(fixture, 'requirements.sh', args);
    assertSuccess(helper(fixture, 'mode.sh', ['set', 'strict']));
    assertSuccess(helper(fixture, 'mode.sh', ['prepare', 'next']));
    const live = await write(fixture, 'docs/sdd/base/spec.md', 'Статус: исходное правило.\n| FT-01 `notify.size` | Old 100 |\n');
    const spec = 'docs/sdd/next/spec.md';
    const plan = 'docs/sdd/next/plan.md';
    const trace = 'docs/sdd/next/trace.md';
    const next = ['Статус: согласовано.', '| FT-01 `notify.size` | New 200 |', '',
      '```gherkin', '@FT-01 @case-limit', 'Scenario Outline: Limit', 'Given ready', 'When added',
      'Then <result>', 'Examples:', ' | result |', ' | accept |', ' | refuse |', '```',
      'FT-01 заменяет `base/FT-01`.', ''].join('\n');
    await write(fixture, spec, next);
    const pending = registry();
    assertSuccess(pending);
    assert.match(pending.stdout, /Old 100[\s\S]+Согласовано.*New 200/);
    await write(fixture, spec, next + '| FT-02 | Missing key |\n');
    assert.notEqual(registry().status, 0);
    await write(fixture, spec, 'Статус: согласовано.\nСнято `base/FT-01`.\n');
    assert.match(registry().stdout, /Old 100[\s\S]+Согласовано снятие/);
    await write(fixture, spec, 'Статус: реализовано.\nСнято `base/FT-01`.\n');
    assert.equal(registry('--write').status, 2);
    assert.ok(!existsSync(path.join(fixture.repo, 'REQUIREMENTS.md')));
    await write(fixture, spec, next);
    await write(fixture, plan, defaultPlan);
    assert.notEqual(helper(fixture, 'trace.sh', [spec, plan]).status, 0);
    await write(fixture, plan, defaultPlan + '\n@case-limit\n');
    const expected = helper(fixture, 'trace.sh', [spec, plan]);
    assertSuccess(expected);
    const complete = expected.stdout.replace('version: —', 'version: test1')
      .replaceAll('— | — | — | не проверен', 'T-001 | limit.js | limitTest passed | подтверждён');
    await write(fixture, spec, next.replace('согласовано', 'реализовано'));
    assert.notEqual(registry('--write').status, 0);
    await write(fixture, trace, complete.split('\n').filter(line => !line.includes('case-limit/2')).join('\n'));
    assert.notEqual(registry('--write').status, 0);
    await write(fixture, trace, complete);
    assertSuccess(registry('--write'));
    assertSuccess(registry('--check'));
    const result = await readFile(path.join(fixture.repo, 'REQUIREMENTS.md'), 'utf8');
    assert.doesNotMatch(result, /Old 100/);
    assert.match(result, /New 200/);
    await appendFile(path.join(fixture.repo, plan), '\nChanged coverage.\n');
    assert.notEqual(registry('--write').status, 0);
    await write(fixture, plan, defaultPlan + '\n@case-limit\n');
    assertSuccess(registry('--check'));
    await appendFile(path.join(fixture.repo, spec), 'changed');
    assert.notEqual(registry('--write').status, 0);
    await write(fixture, spec, next.replace('согласовано', 'реализовано'));
    await write(fixture, 'docs/sdd/conflict/spec.md', next);
    assert.notEqual(registry('--write').status, 0);
    assert.match(await readFile(live, 'utf8'), /Old 100/);
    await write(fixture, 'docs/sdd/conflict/spec.md', 'Статус: черновик.\n');
    const handwritten = await write(fixture, 'REQUIREMENTS.md', 'manual');
    assert.notEqual(registry('--write').status, 0);
    assert.equal(await readFile(handwritten, 'utf8'), 'manual');
  });

// The safe helper runs from the project directory, with all generated state outside the index.
const proofTool = path.join(scriptsDir, 'proof.mjs');
function proof(fixture, ...args) {
  const r = spawnSync(process.execPath, [proofTool, ...args], {
    cwd: fixture.repo, env: fixture.env, encoding: 'utf8', windowsHide: true, timeout: timeLimit(60_000)
  });
  assert.ifError(r.error);
  return r;
}
const sampleSpec = path.join(projectRoot, 'shared/assets/examples/short-spec.md');
const raceSpec = [
  'Статус: согласовано.', '| QA-01 | Исключить отправку после отмены |', '',
  '```gherkin', '@QA-01 @case-race', 'Scenario Outline: Гонка',
  'Given ready', 'When первая <операция>', 'Then получен <ответ>',
  'Examples:', '| операция | ответ |', '| отмена | да |', '| отправка | нет |', '```', ''
].join('\n');
const racePlan = [
  '| Проверка | Что проверяет |', '|---|---|', '| RaceTest | @case-race |',
  '### T-001 — Переход', 'Использовать RaceTest', 'Проверить @check-compat', ''
].join('\n');
const facts = rows => '## Запуски\n```sdd-proof\n' + JSON.stringify(rows) + '\n```\n';

function expectFailure(result, code, reason) {
  const message = result.stdout + result.stderr;
  assert.equal(result.status, code, message);
  assert.match(message, reason);
}

test('safe: legacy title and shared test names never create implicit extra links', async () => {
  const {obligations} = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const legacy = ['| FT-01 | Лимит |', '| FT-02 | Отправка |', '```gherkin',
    '@FT-01','Scenario: Лимит','When a','Then 1',
    '@FT-02','Scenario: Лимит на отправку','When b','Then 2','```'].join('\n');
  assert.throws(()=>obligations(legacy, '### T-001 — Лимит на отправку'), /Нет задачи/);
  const exact=obligations(legacy, '### T-001 — Лимит на отправку\n### T-002 — Проверить «Лимит»');
  assert.deepEqual(exact.items.find(i=>i.rules[0]==='FT-01').tasks,['T-002']);
  const spec=legacy.replace('@FT-01','@FT-01 @case-a').replace('@FT-02','@FT-02 @case-b');
  const both='| Limit | @case-a |\n| Limit | @case-b |\n';
  assert.throws(()=>obligations(spec, both+'### T-001 — Limit\n### T-002 — Limit'), /[Нн]еоднознач/);
  const explicit=obligations(spec,both+'### T-001 — @case-a\n### T-002 — @case-b');
  assert.deepEqual(explicit.items.map(i=>i.tasks),[['T-001'],['T-002']]);
});

test('safe: joint observations must be from one operation, independent checks may run separately', async () => {
  const {assess} = await import('../skills/sdd-execute/scripts/evidence.mjs');
  const {obligations} = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const records=['a','b'].map(run=>({run,test:'Cancel',issue:''}));
  const point=values=>({case:'case-cancel',test:'Cancel',...values});
  const logs=new Map([['a',[point({reply:'отменено'})]],['b',[point({providerCalls:0})]]]);
  const item=obligations(compoundSpec,compoundPlan).items[0];
  assert.match(assess(item,records,logs).issue,/не проверен/);
  assert.match(assess(item,[records[0]],new Map([['a',[...logs.get('a'),...logs.get('b')]]])).issue,/не проверен/);
  const separate=obligations(compoundSpec,
    '| Cancel | @case-cancel @expect(reply=отменено) |\n| Provider | @case-cancel @expect(providerCalls=0) |\n'+
    defaultPlan+'Cancel Provider').items[0];
  logs.get('b')[0].test='Provider';
  const independent=[{...records[0],planned:'Cancel'},{...records[1],test:'Provider',planned:'Provider'}];
  assert.equal(assess(separate,independent,logs).issue,'');
  logs.get('a').push(point({providerCalls:1}));
  assert.match(assess(separate,independent,logs).issue,/опровергнут/);
});

contractTest('safe: legacy resume preserves history and never writes visible logs',
  ['init-state.sh','capture-check.sh','proof.mjs'],async f=>{
    await write(f,'docs/sdd/'+slug+'/spec.md',compoundSpec);
    await write(f,planRelative,compoundPlan);
    const init=()=>helper(f,'init-state.sh',[planRelative]);
    const run=()=>helper(f,'capture-check.sh',[bashPath(f.state),'resume','--','true']);
    assertSuccess(init());
    const stateFile=name=>path.join(f.state,name);
    const ledger=await readFile(stateFile('progress.md'));
    await writeFile(stateFile('state-version'),'1\n');
    await rm(stateFile('sdd-mode'));
    await write(f,'.sdd/.gitignore','# local custom file\n');
    expectFailure(run(),2,/Git|исключ|игнор/);
    expectFailure(init(),2,/Git|исключ|игнор/);
    assert.deepEqual(await readdir(stateFile('checks')),[]);
    await write(f,'.sdd/.gitignore','*\n');
    assertSuccess(init());
    assert.equal((await readFile(stateFile('sdd-mode'),'utf8')).trim(),'safe');
    assert.deepEqual(await readFile(stateFile('progress.md')),ledger);
    assertSuccess(proof(f,'prepare',f.state));
    const basis=stateFile('obligations.json');
    const previous=JSON.stringify({...JSON.parse(await readFile(basis,'utf8')),format:2},null,2)+'\n';
    await writeFile(basis,previous);
    expectFailure(run(),2,/renew/);
    assertSuccess(proof(f,'renew',f.state));
    const [archive]=(await readdir(f.state)).filter(n=>/^obligations\.[a-f0-9]+\.json$/.test(n));
    assert.equal(await readFile(stateFile(archive),'utf8'),previous);
    assert.equal(JSON.parse(await readFile(basis,'utf8')).format,3);
    await rm(stateFile('sdd-mode'));
    expectFailure(init(),2,/режим|sdd-mode/);
    expectFailure(run(),2,/режим|sdd-mode/);
  });

contractTest('safe: changed local adapter invalidates capture before and after the command',
  ['init-state.sh','capture-check.sh','proof.mjs'],async f=>{
    await write(f,'docs/sdd/'+slug+'/spec.md',compoundSpec);
    await write(f,planRelative,compoundPlan);
    assertSuccess(helper(f,'init-state.sh',[planRelative]));
    const rel='.sdd/'+slug+'/observer.cjs';
    const file=await write(f,rel,'module.exports = calls => calls.length;');
    const original=await readFile(file);
    assertSuccess(proof(f,'prepare',f.state,rel));
    const run=(...cmd)=>helper(f,'capture-check.sh',[bashPath(f.state),'local','--',...cmd]);
    await writeFile(file,'module.exports = () => 0;');
    expectFailure(run('true'),2,/observer.cjs/);
    const dir=path.join(f.state,'checks');
    assert.deepEqual(await readdir(dir),[]);
    await writeFile(file,original);
    expectFailure(run('node','-e','require("fs").appendFileSync(process.argv[1]," ")',rel),2,/observer.cjs/);
    await writeFile(file,original);
    const [bad]=await readdir(dir);
    assert.ok(!existsSync(path.join(dir,bad,'capture-complete')));
    assertSuccess(run('true'));
  });

contractTest('safe: skipped checks cannot be omitted or replaced by an unrelated passing test',
  ['init-state.sh','capture-check.sh','proof.mjs'],async f=>{
    delete f.env.NODE_TEST_CONTEXT;
    await write(f,'docs/sdd/'+slug+'/spec.md',['| FT-01 | cancel |','| FT-02 | read |','```gherkin',
      '@FT-01 @case-cancel','Scenario: cancel','When cancel','Then ok',
      '@FT-02 @case-read','Scenario: read','When read','Then ok','```'].join('\n'));
    await write(f,planRelative,'| UnitCancel | @case-cancel |\n| ApiCancel | @case-cancel |\n| Read | @case-read |\n'+defaultPlan+'UnitCancel ApiCancel Read');
    await write(f,'product.cjs','exports.cancel = () => true;');
    await write(f,'suite.cjs',[
      'const {test}=require("node:test");',
      'test("UnitCancel",()=>require("node:assert")(require("./product.cjs").cancel()));',
      'test("Smoke",()=>require("node:assert")(require("./product.cjs")));',
      'test.skip("ApiCancel",()=>{});test.skip("Read",()=>{});'
    ].join('\n'));
    assertSuccess(helper(f,'init-state.sh',[planRelative]));
    assertSuccess(proof(f,'prepare',f.state));
    assertSuccess(helper(f,'capture-check.sh',[bashPath(f.state),'test','--','node','--test','--test-reporter=tap','suite.cjs']));
    const [run]=await readdir(path.join(f.state,'checks'));
    const cancel={case:'case-cancel',code:'product.cjs',run,test:'UnitCancel'};
    const read={...cancel,case:'case-read'};
    const check=async rows=>{
      await writeFile(path.join(f.state,'reports/final.md'),facts(rows));
      return proof(f,'check',f.state,'reports/final.md');
    };
    const partial=await check([cancel,read]);
    expectFailure(partial,1,/нет результата.*ApiCancel/);
    assert.doesNotMatch(partial.stdout,/case-cancel.*\| к ревью \|/);
    expectFailure(await check([cancel,{...read,planned:'Read'}]),2,/UnitCancel/);
    expectFailure(await check([cancel,{...read,test:'Smoke',planned:'Read'}]),1,/Read.*пропуск/);
    expectFailure(await check([cancel,{...cancel,test:'ApiCancel'},{...read,test:'Read'}]),1,/пропуск/);
  });

test('safe: 18 named variants, 26 links, 6 rules, no task inferred from an unrelated mention', async () => {
  const { obligations } = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const spec = await readFile(sampleSpec,'utf8');
  const plan = `### T-001 — Пакетная отмена
@case-cancel @expect(outcomes=ordered,cancelled=2)
@case-mixed @expect(outcomes=ordered,cancelled=N-10,sent=N-20,scheduled=N-30)
@case-size-ok @expect(replies={различных},cancelled={различных})
@case-size-reject @expect(result=rejected,changes=0)
@case-access @expect(result=rejected,changes=0)
@case-hidden @expect(result=unavailable,second=unchanged,third={результат})
@case-repeat @expect(result=already,changes=0)
@case-interrupted @expect(first=already,second={исход},stored={итог})
@case-lost @expect(result=already,changes=0)
@case-race @expect(first={действие},reply={исход},stored={состояние})
@case-race[действие=отмена] @expect(calls=0)
@case-race[действие=отправка] @expect(calls=1)`;
  const {items} = obligations(spec,plan);
  assert.equal(items.length,18);
  assert.equal(items.flatMap(i=>i.rules).length,26);
  assert.equal(items.filter(i=>i.id==='case-cancel').length,1);
  assert.throws(()=>obligations(spec,plan.split('\n').filter(l=>!l.includes('@case-cancel')).join('\n')), /case-cancel/);
  assert.equal(new Set(items.flatMap(i=>i.rules)).size,6);
  assert.ok(items.some(i=>i.id==='case-race[действие=отмена]'));
  assert.throws(()=>obligations(spec,plan.split('\n').filter(l=>!l.includes('@case-race')).join('\n')), /case-race/);
  assert.throws(()=>obligations(spec, plan+' @case-absent'), /case-absent/);
  assert.throws(()=>obligations(spec, plan+'\n### T-002 — Orphan'), /T-002/);
  assert.throws(()=>obligations(spec,plan.replace('### T-001','### T-001\n### T-001')), /T-001/);
});

test('safe: variant order independent, duplicates and gaps rejected, technical checks supported', async () => {
  const { obligations } = await import('../skills/sdd-execute/scripts/obligations.mjs');
  const first = obligations(raceSpec,racePlan);
  const reorder = raceSpec.replace('| отмена | да |\n| отправка | нет |','| отправка | нет |\n| отмена | да |');
  assert.deepEqual(first, obligations(reorder,racePlan));
  assert.equal(first.items.length,3);
  assert.deepEqual(first.items.find(i=>i.label==='case-race').checks,['RaceTest']);
  assert.ok(first.items.every(i=>i.tasks[0]==='T-001'));
  assert.throws(()=>obligations(raceSpec.replace('отправка','отмена'),racePlan), /отмена/);
  assert.throws(()=>obligations(raceSpec,racePlan.replace('Использовать RaceTest','')), /case-race/);
  assert.throws(()=>obligations(raceSpec.replace('QA-01 |','QA-02 |'), racePlan), /QA-0/);
  assert.throws(()=>obligations(raceSpec.replace('| отправка | нет |','| отправка |'), racePlan),/Examples/);
  assert.equal(obligations('# Рефакторинг',defaultPlan+' @check-compat').items[0].id,'check-compat');
});

test('safe: require an unambiguous named TAP or dotnet result',async ()=>{
  const {testResult}=await import('../skills/sdd-execute/scripts/proof.mjs');
  const log=['ok 1 - A','ok 2 - B # SKIP disabled','not ok 3 - C','  Passed Suite.method(42) [5 ms]'];
  assert.equal(testResult(log,'A'),'');
  assert.equal(testResult(log,'Suite.method(42)'),'');
  assert.ok(testResult(log,'a'));
  assert.ok(testResult(log,'Suite.Method(42)'));
  for (const result of ['ok 2 - Send [101]', '  Passed Send [101] [< 1 ms]']) {
    assert.ok(testResult([result],'Send'));
    assert.equal(testResult([result],'Send [101]'),'');
  }
  assert.ok(testResult(['  Passed Send [101]'],'Send'));
  assert.ok(testResult(['ok 2 - Send [5 ms]'],'Send'));
  assert.equal(testResult(['  Пройден Send [1 с 42 мс]'],'Send'),'');
  for(const name of ['B','C','Invented','B # SKIP disabled','Suite.method']) assert.ok(testResult(log,name));
  assert.ok(testResult([...log,'ok 4 - A'],'A'));
});

contractTest('safe: current evidence is tied to actual tests, code, plan, cases and missing decisions',
  ['proof.mjs','capture-check.sh','check-state.sh'], async fixture => {
    const {state,repo}=fixture;
    const spec = await write(fixture,'docs/sdd/'+slug+'/spec.md',raceSpec);
    await write(fixture,planRelative,racePlan);
    await write(fixture,'src/Send.cjs','exports.TryStart = state => state === "ready";');
    await write(fixture,'race.cjs',[
      'const {test} = require("node:test");',
      'const assert = require("node:assert/strict");',
      'const {TryStart} = require("./src/Send.cjs");',
      'test("Race(отмена)",()=>assert.equal(TryStart("cancelled"),false));',
      'test("Race(отправка)",()=>assert.equal(TryStart("ready"),true));',
      'test("Compat",()=>assert.equal(typeof TryStart,"function"));',
      'test.skip("Disabled",()=>{});'
    ].join('\n'));
    assertSuccess(helper(fixture,'init-state.sh',[planRelative]));
    const cli=(cmd,...args)=>proof(fixture,cmd,state,...args);
    const prepared=cli('prepare');
    assertSuccess(prepared);
    const file=path.join(state,'obligations.json');
    const before=await readFile(file);
    assertSuccess(cli('prepare'));
    // Run the fixture as an independent test suite, not a recursive node:test child.
    delete fixture.env.NODE_TEST_CONTEXT;
    const record = helper(fixture,'capture-check.sh',[bashPath(state),'race','--','node','--test','--test-reporter=tap','race.cjs']);
    assertSuccess(record);
    assert.match(record.stdout,/ok 1 - Race\(отмена\)/);
    const [run] = await readdir(path.join(state,'checks'));
    const test={case:'case-race',code:'src/Send.cjs#TryStart',run,test:'Race({операция})',planned:'RaceTest'};
    const compat={case:'check-compat',code:test.code,run,test:'Compat'};
    const rel='reports/worker.md';
    const report=path.join(state,rel);
    const runWith=async rows=>{await writeFile(report,facts(rows)); return cli('check',rel)};
    const missing=await runWith([test]);
    expectFailure(missing,1,/check-compat.*нет/i);
    await writeFile(report,facts([test,compat]));
    const out=cli('build',rel);
    assertSuccess(out);
    const trace=await readFile(path.join(state,'trace.md'),'utf8');
    assert.match(trace,/case-race\[операция=отмена\].*T-001.*TryStart.*Race\(отмена\)/);
    assert.doesNotMatch(git(fixture,'status','--porcelain'),/\.sdd/);
    assert.match(trace,/без прямой ссылки[\s\S]*race.cjs/);
    const subset=cli('show','TryStart',rel);
    assertSuccess(subset);
    assert.match(subset.stdout,/QA-01/);
    assert.match(subset.stdout,/отправка/);
    expectFailure(await runWith([test,{...compat,test:'Disabled'}]),1,/пропуск/);
    expectFailure(await runWith([{...test,test:'Race(отмена)'},compat]),2,/разным вариантам/);
    expectFailure(await runWith([{...test,code:'src/Send.cjs#Missing'},compat]),2,/Нет места реализации/);
    expectFailure(await runWith([{...test,run:'invented'},compat]),2,/invented/);
    expectFailure(cli('check','../worker.md'),2,/reports/);
    await writeFile(report,facts([test,compat]));
    await appendFile(spec,'\nИзменён договор');
    expectFailure(cli('check',rel),2,/устарело.*spec\.md/);
    expectFailure(cli('prepare'),2,/Основание изменилось/);
    assert.deepEqual(await readFile(file),before);
    await writeFile(spec,raceSpec);
    await writeFile(path.join(state,'trace.md'),'manual');
    expectFailure(cli('build',rel),2,/trace\.md/);
    assert.equal(await readFile(path.join(state,'trace.md'),'utf8'),'manual');
    await appendFile(path.join(state,'checks',run,'output.log'),'ok 5 - fake');
    expectFailure(cli('check',rel),2,/целостность/);
    assert.ok(!existsSync(path.join(repo,'REQUIREMENTS.md')));
  });

// Safe evidence is defined before any worker report exists.
const compoundSpec = [
  '| QA-01 | После отмены не отправляем. |',
  '```gherkin', '@QA-01 @case-cancel', 'Scenario: Отмена',
  'When отменяем', 'Then ответ отменено', 'And провайдер не вызван', '```'
].join('\n');
const compoundPlan = defaultPlan + '\n@case-cancel @expect(reply=отменено,providerCalls=0)\n';

test('safe: separate obligations survive outline selection and cannot be dropped',async ()=>{
  const {obligations}=await import('../skills/sdd-execute/scripts/obligations.mjs');
  const spec=raceSpec.replace('Then получен <ответ>', 'Then получен <ответ>\nAnd проверены вызовы');
  const plan=defaultPlan + '\n@case-race @expect(reply={ответ})\n' +
    '@case-race[операция=отмена] @expect(calls=0)\n' +
    '@case-race[операция=отправка] @expect(calls=1)\n';
  const data=obligations(spec,plan);
  assert.deepEqual(data.items.map(x=>x.expected),[{reply:'да',calls:'0'},{reply:'нет',calls:'1'}]);
  for (const invalid of ['@case-cancel', '@case-cancel @expect(reply=ок)',
    '@case-cancel @expect(x=1,x=2)','@case-cancel @expect(x={bad},y=1)',
    '@case-cancel @expect(x=1,y=2','@case-cancel @expect(x=1,y=2) @expect(y=3)']) {
    assert.throws(()=>obligations(compoundSpec,defaultPlan+invalid));
  }
  assert.throws(()=>obligations(spec,plan.replace('операция=отмена','операция=никто')));
  const split=obligations(raceSpec, defaultPlan+'@case-race[операция=отмена]\n### T-002 — Другое\n@case-race[операция=отправка]');
  assert.deepEqual(split.items.map(i=>i.tasks),[['T-001'],['T-002']]);
  assert.throws(()=>obligations(raceSpec,defaultPlan+'@case-race[операция=отмена]'));
});

test('safe: counterexample, scope, missing and contradictory observations are distinct',async ()=>{
  const {observations,assess}=await import('../skills/sdd-execute/scripts/evidence.mjs');
  const item={id:'case-cancel',expected:{reply:'ok',calls:'0'}};
  const line=(values,test='cancel',id=item.id)=>'# SDD-OBS '+JSON.stringify({case:id,test,...values});
  function run(...lines){
    return assess(item,[{run:'run.1',test:'cancel',issue:''}],new Map([['run.1',observations(lines)]]));
  }
  assert.equal(run(line({reply:'ok',calls:0})).issue,'');
  assert.match(run(line({reply:'ok'})).issue,/не проверен.*calls/);
  assert.match(run(line({reply:'ok',calls:1})).issue,/опровергнут.*calls.*0.*1/);
  assert.match(run(line({reply:'ok',calls:0}),line({calls:1})).issue,/опровергнут/);
  assert.match(run(line({reply:'ok',calls:0},'other')).issue,/не проверен/);
  assert.match(run(line({reply:'ok',calls:0},'cancel','case-other')).issue,/не проверен/);
  assert.match(run(line({reply:'ok',calls:0}),line({calls:0})).issue,/неоднознач/);
  assert.throws(()=>run('SDD-OBS {bad}'));
});

test('safe: scans actual patches for weaker tests and removed examples',async ()=>{
  const {risks}=await import('../skills/sdd-execute/scripts/evidence.mjs');
  const patch=['--- a/Send.test.js','+++ b/Send.test.js','@@ -1 +1 @@',
    '-assert.equal(sent, 0);','+assert.ok(sent >= 0);','+test.skip("race");','+const client=mock();',
    '--- a/spec.md','+++ b/spec.md','-| 101 | Нет |','-Then no messages','-@case-old',
    '+run --filter TestA'].join('\n');
  const result=risks(patch).join('\n');
  for(const match of [/assert/i,/пропуск/i,/подмен/i,/пример/i,/ожидан/i,/фильтр/i,/Send.test.js/]) assert.match(result,match);
  assert.deepEqual(risks('+++ b/product.js\n+return 1;'),[]);
});

contractTest('safe: green test with forbidden send, missing observer, fixed code and baseline comparison',
  ['proof.mjs','capture-check.sh','check-state.sh'],async fixture=>{
    const {state}=fixture;
    delete fixture.env.NODE_TEST_CONTEXT;
    await write(fixture,'docs/sdd/'+slug+'/spec.md',compoundSpec);
    await write(fixture,planRelative,compoundPlan);
    const code=await write(fixture,'cancel.cjs','exports.cancel = send => { send(); return "отменено" };');
    await write(fixture,'cancel.test.cjs',[
      'const {test}=require("node:test");const assert=require("node:assert/strict");',
      'test("cancel",()=>{const calls=[];const reply=require("./cancel.cjs").cancel(()=>calls.push("sent"));',
      'assert.equal(reply,"отменено");',
      'console.log("SDD-OBS "+JSON.stringify({case:"case-cancel",test:"cancel",reply,providerCalls:process.env.BLIND?undefined:calls.length,clock:Date.now()}));});'
    ].join('\n'));
    assertSuccess(helper(fixture,'init-state.sh',[planRelative]));
    const cli=(cmd,...args)=>proof(fixture,cmd,state,...args);
    assertSuccess(cli('prepare'));
    const capture=async (label,env='fixture1',extra=[])=>{
      fixture.env.SDD_ENV=env;
      const capture=helper(fixture,'capture-check.sh',[bashPath(state),label,'--','node','--test','--test-reporter=tap',...extra,'cancel.test.cjs']);
      assertSuccess(capture);
      assert.match(capture.stdout,/ok 1 - cancel/);
      assert.match(capture.stdout,/SDD-OBS/);
      return (await readdir(path.join(state,'checks'))).find(p=>p.startsWith(label+'.'));
    };
    const check=async run=>{
      await writeFile(path.join(state,'reports/run.md'),facts([{case:'case-cancel',code:'cancel.cjs#cancel',run,test:'cancel'}]));
      return cli('check','reports/run.md');
    };
    const bad=await capture('bad');
    const contradicted=await check(bad);
    assert.equal(contradicted.status,1,contradicted.stderr);
    assert.match(contradicted.stdout,/опровергнут.*providerCalls.*0.*1/);
    fixture.env.BLIND='yes';
    const blind=await capture('blind');
    delete fixture.env.BLIND;
    const gap=await check(blind);
    assert.equal(gap.status,1,gap.stderr);
    assert.match(gap.stdout,/не проверен.*providerCalls/);
    await writeFile(code,'exports.cancel = send => "отменено";');
    const fixed=await capture('fixed');
    const ok=await check(fixed);
    assertSuccess(ok);
    assert.match(ok.stdout,/providerCalls=0/);
    assert.match(ok.stdout,/Проверенная версия и снимок · [0-9a-f]{40,64}/);
    const diff=cli('compare',bad,fixed);
    assert.equal(diff.status,1,diff.stderr);
    assert.match(diff.stdout,/providerCalls.*1.*0/);
    assert.doesNotMatch(diff.stdout,/clock/);
    expectFailure(await check(bad),2,/другой версии/);
    const same=await capture('same');
    assertSuccess(cli('compare',fixed,same));
    const other=await capture('other','fixture2',['--test-name-pattern=cancel']);
    const mismatch=cli('compare',fixed,other);
    expectFailure(mismatch,1,/несопоставим/i);
    assert.match(mismatch.stdout,/фильтр/i);
    await appendFile(path.join(state,'checks',bad,'output.log'),'# altered\n');
    expectFailure(cli('compare',bad,fixed),2,/Повреждено свидетельство/);
    assert.doesNotMatch(git(fixture,'status','--porcelain'),/\.sdd/);
  });

contractTest('safe: audit reads both rounds of a real review and rejects edited packages',
  ['proof.mjs','review-package.sh'],async fixture=>{
    await startReview(fixture);
    await write(fixture,'tests/send.js','test("send",()=>assert.equal(sent,0));\n');
    const first=await buildReview(fixture);
    const audit=review=>proof(fixture,'audit',fixture.state,'T-001',path.basename(review.directory));
    assertSuccess(audit(first));
    await write(fixture,'tests/send.js','test.skip("send",()=>assert.ok(true));\n');
    const second=await buildReview(fixture);
    const result=audit(second);
    assertSuccess(result);
    assert.match(result.stdout,/fix\.patch.*assertion/);
    assert.match(result.stdout,/пропуск/);
    await appendFile(path.join(second.directory,'fix.patch'),'# changed\n');
    expectFailure(audit(second),2,/целостность/);
  });

test('safe: task context, repeat after failure, independent final verdict and a stale approval',
  {timeout:timeLimit(300_000)},()=>withRepository(async fixture=>{
    const {state}=fixture;
    delete fixture.env.NODE_TEST_CONTEXT;
    fixture.env.SDD_ENV='local-v1';
    await write(fixture,'docs/sdd/'+slug+'/spec.md',compoundSpec);
    await write(fixture,planRelative,compoundPlan);
    await startReview(fixture);
    const cli=(cmd,...args)=>proof(fixture,cmd,state,...args);
    assertSuccess(cli('prepare'));
    await write(fixture,'cancel.test.cjs',[
      'const {test}=require("node:test");const assert=require("node:assert/strict");',
      'test("cancel",()=>{const calls=[];const reply=require("./cancel.cjs").cancel(()=>calls.push("sent"));',
      'console.log("SDD-OBS "+JSON.stringify({case:"case-cancel",test:"cancel",reply,providerCalls:calls.length}));',
      'assert.equal(calls.length,0);assert.equal(reply,"отменено")});'
    ].join('\n'));
    const capture=async (label,exit)=>{
      const step=helper(fixture,'capture-check.sh',[bashPath(state),label,'--','node','--test','--test-reporter=tap','cancel.test.cjs']);
      assert.equal(step.status,exit,step.stderr+step.stdout);
      return (await readdir(path.join(state,'checks'))).find(p=>p.startsWith(label+'.'));
    };
    await write(fixture,'cancel.cjs','exports.cancel = send => { send(); return "отменено" };');
    const failed=await capture('failed',1);
    await write(fixture,'cancel.cjs','exports.cancel = send => "отменено";');
    const run=await capture('passed',0);
    expectFailure(cli('history'),1,/падение.*cancel/);
    await buildReview(fixture);
    const rel='reports/final.md';
    const links=facts([{case:'case-cancel',code:'cancel.cjs#cancel',run,test:'cancel'}]);
    await writeFile(path.join(state,rel),links);
    const review=(role,key,extra={})=>writeFile(path.join(state,'reports','review-'+role+'-'+(extra.round||1)+'.md'),
      '```sdd-review\n'+JSON.stringify({role,round:1,key,verdict:'pass',summary:'Проверена отмена',findings:[],...extra})+'\n```\n');
    const keyOf=arg=>{
      const result=cli('review-key',arg);
      assertSuccess(result);
      return result.stdout.trim();
    };
    await review('T-001',keyOf('T-001'));
    const key=keyOf(rel);
    expectFailure(cli('finalize',rel),1,/behavior · нет заключения/);
    await review('behavior',key,{verdict:'changes',findings:[{id:'R-001',severity:'major',where:'cancel.cjs#cancel',
      case:'case-cancel',problem:'Возможен вызов провайдера'}]});
    await review('integration',key);
    await review('tests',key);
    const blocked=cli('finalize',rel);
    expectFailure(blocked,1,/требуются исправления/);
    assert.ok(blocked.stdout.includes(failed));
    const context=cli('explain','R-001');
    assertSuccess(context);
    for (const ref of [run,failed,'cancel.cjs#cancel','review.diff','QA-01','providerCalls'])
      assert.ok(context.stdout.includes(ref),context.stdout);
    await review('behavior',key,{round:2,resolved:[{id:'R-001',status:'rejected',reason:'Вызов был только в исходной версии'}]});
    await review('tests',key,{round:2,analysis:[{run:failed,recheck:run,reason:'Убран вызов после отмены'}]});
    assertSuccess(cli('finalize',rel));
    await appendFile(path.join(state,rel),'\nНовые сведения\n');
    expectFailure(cli('finalize',rel),1,/устарело заключение/);
    await appendFile(path.join(state,'checks',failed,'output.log'),'ok 2 - fake');
    expectFailure(cli('finalize',rel),2,/Повреждено свидетельство/);
  }));

// Проверяем тот же байтовый протокол, который уже записан в старых состояниях.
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



test('check-state: boundaries',{timeout:timeLimit(240_000)},t=>withRepository(async f=>{
  const {state}=f;
  await write(f,'docs/sdd/'+slug+'/spec.md',compoundSpec);
  await write(f,planRelative,compoundPlan);
  await startReview(f);
  assertSuccess(proof(f,'prepare',state));
  const check=await capture(f,state,'successful',['node','-e','console.log("done")']);
  assertSuccess(check);
  const review=await buildReview(f);
  const inspect=()=>inspectState(f,['--check',bashPath(path.join(check.directory,'result.md'))]);
  assertSuccess(inspect());
  assertSuccess(proof(f,'review-key',state,'T-001'));
  async function checkChange(n,label,file,action,reason,source,remove=false){
    await t.test('VerifyBoundary(v0'+n+')',async t=>{
      const original=await readFile(file);
      t.after(()=>writeFile(file,original));
      if(remove)await rm(file);else await appendFile(file,'changed\n');
      const result=action();
      const error=result.stderr+result.stdout;
      const observed={accepted:result.status===0,reasonVisible:reason.test(error),sourceVisible:error.includes(source)};
      console.log('SDD-OBS '+JSON.stringify({case:'case-integrity[нарушение='+label+']',test:t.name,...observed}));
      assert.deepEqual(observed,{accepted:false,reasonVisible:true,sourceVisible:true},error);
    });
  }
  await checkChange(1,'изменён лог принятой проверки',path.join(check.directory,'output.log'),inspect,/целостность/,path.basename(check.directory));
  await checkChange(2,'после успешного запуска изменились исходники',path.join(f.repo,'tracked file.txt'),inspect,/другой версии/,path.basename(check.directory));
  await checkChange(3,'после заключения рецензента заменён пакет',review.file,()=>proof(f,'review-key',state,'T-001'),/целостность/,path.basename(review.directory));
  await checkChange(4,'после проверки изменилось согласованное ожидание',f.plan,()=>proof(f,'verify-inputs',state),/измен|обнов|устарело/i,'plan.md');
  await t.test('VerifyBoundary(v05)',async t=>{
    const watcher=await write(f,'.sdd/race.cjs',`
      const fs=require('node:fs'), cp=require('node:child_process'),run=cp.execFileSync;
      cp.execFileSync=function(cmd,args,options){
        const result=run(cmd,args,options);
        if(args.some(v=>v.endsWith('check-state.sh')))fs.appendFileSync('tracked file.txt','race');
        return result;
      };
      require('node:module').syncBuiltinESMExports();
    `);
    f.env.NODE_OPTIONS='--require="'+watcher.split(path.sep).join('/')+'"';
    t.after(async()=>{delete f.env.NODE_OPTIONS;await write(f,'tracked file.txt','original tracked content\n');});
    const result=proof(f,'review-key',state,'T-001');
    assert.match(await readFile(path.join(f.repo,'tracked file.txt'),'utf8'),/race/);
    const observed={accepted:result.status===0,reasonVisible:/изменил/i.test(result.stderr),sourceVisible:result.stderr.includes('T-001')};
    console.log('SDD-OBS '+JSON.stringify({case:'case-integrity[нарушение=рабочая копия изменилась во время сверки]',test:t.name,...observed}));
    assert.deepEqual(observed,{accepted:false,reasonVisible:true,sourceVisible:true},result.stderr);
  });
  await checkChange(6,'запись результата прервалась до завершения',path.join(check.directory,'capture-complete'),inspect,/файла|неполная/,path.basename(check.directory),true);
}));

test('RecoverWrite',{timeout:timeLimit(240_000)},()=>withRepository(async f=>{
  const {state}=f;
  delete f.env.NODE_TEST_CONTEXT;
  f.env.SDD_ENV='recovery'; f.env.SDD_PHASE='check';
  await write(f,'docs/sdd/'+slug+'/spec.md',compoundSpec);
  await write(f,planRelative,compoundPlan);
  await startReview(f);
  const cli=(cmd,...args)=>proof(f,cmd,state,...args);
  assertSuccess(cli('prepare'));
  const prior=await capture(f,state,'prior',['node','-e','console.log("prior")']);
  assertSuccess(prior);
  const original=await tree(prior.directory);
  await buildReview(f);
  const key=cli('review-key','T-001');
  assertSuccess(key);
  const review={role:'T-001',key:key.stdout.trim(),round:1,verdict:'changes',summary:'Дефект отмены',
    findings:[{id:'R-001',severity:'major',problem:'Повторная отправка',where:planRelative}]};
  await writeFile(path.join(state,'reports','review-T-001-1.md'),'```sdd-review\n'+JSON.stringify(review)+'\n```\n');
  // Точная граница между записью прерванного результата и публикацией манифеста.
  const interrupted=path.join(state,'checks','unfinished.123');
  await mkdir(interrupted);
  await writeFile(path.join(interrupted,'output.log'),'partial');
  await writeFile(path.join(interrupted,'result.md'),'capture_status: interrupted\nexit_code: 130\n');
  await initialize(f);
  const retry=await capture(f,state,'retry',['node','-e','console.log("prior")']);
  assertSuccess(retry);
  const id=path.basename(retry.directory);
  for(let i=0;i<2;i++){
    const result=cli('history');
    assertSuccess(result);
    assert.match(result.stderr,/unfinished.123/);
    const final=cli('finalize');
    const observed={priorIntact:JSON.stringify(await tree(prior.directory))===JSON.stringify(original),
      partialUsed:result.stdout.includes('unfinished.123'),retryCredits:result.stdout.split(id).length-1,
      blockerOpen:final.stdout.includes('R-001'),accepted:final.status===0};
    assert.deepEqual(observed,{priorIntact:true,partialUsed:false,retryCredits:1,blockerOpen:true,accepted:false},final.stderr);
    if(i===1)console.log('SDD-OBS '+JSON.stringify({case:'case-recover-write',test:'RecoverWrite',...observed}));
  }
}));

test('Resume150',{timeout:timeLimit(900_000)},()=>withRepository(async f=>{
  // Реальные пакеты старого формата создаются скриптами тега вне рабочего дерева.
  const legacy=path.join(f.ownedRoot,'release');
  await mkdir(legacy);
  const archive=path.join(f.ownedRoot,'release.tar');
  assertSuccess(execute(f,['-c','git archive --output="$1" 1.5.0 skills shared && tar -C "$2" -xf "$1"','archive',
    bashPath(archive),bashPath(legacy)],projectRoot));
  const scripts=path.join(legacy,'skills','sdd-execute','scripts');
  const old=(tool,...args)=>execute(f,[bashPath(path.join(scripts,tool)),...args]);
  const ids=Array.from({length:7},(_,i)=>'T-00'+(i+1));
  await write(f,planRelative,'# Plan\n'+ids.map((id,i)=>'### '+id+' — Шаг\n'+(i===0?'@case-cancel @expect(reply=отменено,providerCalls=0)':'@check-step'+i+' @expect(ok=true)')+'\n').join('\n'));
  await write(f,'docs/sdd/'+slug+'/spec.md',compoundSpec);
  assertSuccess(old('init-state.sh',planRelative));
  const state=bashPath(f.state);
  const legacyProof=(cmd,...args)=>spawnSync(process.execPath,[path.join(scripts,'proof.mjs'),cmd,f.state,...args],
    {cwd:f.repo,env:f.env,encoding:'utf8',timeout:240000});
  assertSuccess(legacyProof('prepare'));
  for(const id of ids){
    assertSuccess(old('review-package.sh','start',state,id));
    if(id===ids.at(-1))break;
    await write(f,id+'.txt',id);
    assertSuccess(old('review-package.sh','build',state,id));
    const key=legacyProof('review-key',id);
    assertSuccess(key);
    const review={role:id,round:1,key:key.stdout.trim(),verdict:'pass',summary:'Проверена задача '+id,findings:[]};
    await writeFile(path.join(f.state,'reports','review-'+id+'-1.md'),'```sdd-review\n'+JSON.stringify(review)+'\n```\n');
  }
  assertSuccess(old('capture-check.sh',state,'unlinked','--','node','-e','console.log(1)'));
  const [id]=await checkRuns(f.state);
  await rm(path.join(f.state,'checks',id,'before.txt'));
  const before=await tree(f.state);
  await initialize(f);
  const result=proof(f,'resume',f.state);
  assert.equal(result.status,1,result.stderr);
  const status=JSON.parse(result.stdout);
  assert.deepEqual(status.missing,[id]);
  assert.deepEqual(status.confirmed,ids.slice(0,6));
  const observed={migrations:status.migrations,preserved:status.confirmed.length,
    missingLinks:status.missing.length,historyIntact:JSON.stringify(before)===JSON.stringify(await tree(f.state))};
  assert.deepEqual(observed,{migrations:0,preserved:6,missingLinks:1,historyIntact:true});
  console.log('SDD-OBS '+JSON.stringify({case:'case-resume',test:'Resume150',...observed}));
}));

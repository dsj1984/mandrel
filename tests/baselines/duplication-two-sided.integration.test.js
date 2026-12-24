/**
 * The duplication gate over real git repositories and the installed jscpd:
 * what a branch adds is judged by scanning the checkout and the merge base,
 * and nothing is read from or written to a committed file.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCheckBaselines } from '../../.agents/scripts/check-baselines.js';
import {
  scanCheckout,
  scanCommit,
} from '../../.agents/scripts/lib/baselines/duplication-two-sided.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.agents/scripts/check-baselines.js',
);

/** Under a husky hook `GIT_DIR` names another worktree's repository. */
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !k.startsWith('GIT_') && !k.startsWith('BASELINE_'),
  ),
);

/** `to - from` one-line functions; equal `salt`s are copies of each other. */
const code = (salt, from, to) =>
  Array.from({ length: to - from }, (_, i) => {
    const n = from + i;
    return `export function ${salt}${n}(a, b) { const c${n} = a * ${n} + b; return c${n} > ${n} ? a : b - c${n}; }\n`;
  }).join('');

function git(root, ...args) {
  const res = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: CLEAN_ENV,
  });
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

/** @param {Record<string, string|null>} files `null` removes the file. */
function commit(root, files, ...message) {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    if (text === null) fs.rmSync(abs);
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
    }
  }
  git(root, 'add', '-A');
  const body = message.length > 0 ? message : ['chore: change'];
  git(root, 'commit', '-q', ...body.flatMap((part) => ['-m', part]));
}

function configOf(gate) {
  return JSON.stringify({
    project: {
      baseBranch: 'main',
      paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
    },
    delivery: {
      quality: {
        gates: {
          duplication: { floors: { '*': { percentage: 100 } }, ...gate },
        },
      },
    },
  });
}

/** A repository on `story`, one commit ahead of nothing, `main` at `files`. */
function repo(files, gate = {}) {
  const root = makeTempDir('dup-two-sided-');
  git(root, 'init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.email', 'dup@example.com'],
    ['user.name', 'dup'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
  ]) {
    git(root, 'config', key, value);
  }
  commit(root, { '.agentrc.json': configOf(gate), ...files });
  git(root, 'checkout', '-q', '-b', 'story');
  return root;
}

const ARGV = ['--gate', 'duplication', '--no-friction'];

async function check(root, env = {}) {
  const { exitCode, report } = await runCheckBaselines({
    argv: ARGV,
    cwd: root,
    env,
  });
  return { exitCode, gate: report.gates[0] };
}

async function text(root) {
  const { output } = await runCheckBaselines({
    argv: [...ARGV, '--format', 'text'],
    cwd: root,
    env: {},
  });
  return output;
}

function cli(root, env = {}) {
  const res = spawnSync(process.execPath, [CLI, ...ARGV], {
    cwd: root,
    encoding: 'utf8',
    env: { ...CLEAN_ENV, ...env },
  });
  return { status: res.status, report: JSON.parse(res.stdout) };
}

/** Delete one loose object, as a damaged or partial clone would lack it. */
function loseBlob(root, spec) {
  const sha = git(root, 'rev-parse', spec);
  const file = path.join(root, '.git/objects', sha.slice(0, 2), sha.slice(2));
  // Git writes it read-only, which Windows refuses to delete.
  fs.chmodSync(file, 0o666);
  fs.rmSync(file);
}

const regressed = (gate) => gate.regressions.map((r) => r.key).sort();

const SHARED = code('s', 0, 20);

/** `b.js` and `c.js` share a clone that `a.js` shares most of. */
const TRIO = {
  'src/a.js': `${code('ua', 100, 110)}${code('s', 0, 18)}${code('uz', 100, 110)}`,
  'src/b.js': code('ub', 100, 110) + SHARED,
  'src/c.js': code('uc', 100, 110) + SHARED,
};

describe('duplication gate — the per-file rule', () => {
  it('fails a block copied into an existing file, naming both files and the lines', async () => {
    const root = repo({
      'src/a.js': code('a', 0, 20),
      'src/b.js': code('b', 0, 20),
    });
    commit(root, { 'src/b.js': code('b', 0, 20) + code('a', 0, 10) });
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 4);
    // Each file gained its first clone, so each counted 0 at the base.
    assert.deepEqual(regressed(gate), ['src/a.js', 'src/b.js']);
    const b = gate.regressions.find((r) => r.key === 'src/b.js');
    assert.equal(b.base.duplicatedLines, 0);
    assert.equal(b.base.totalLines, 20);
    assert.deepEqual(b.head.partners, ['src/a.js']);
    assert.match(
      await text(root),
      /· src\/b\.js: duplicatedLines 0 → 10, shared with src\/a\.js$/m,
    );
  });

  it('names a clone inside one file as shared with itself', async () => {
    const root = repo({ 'src/a.js': code('a', 0, 10) });
    commit(root, { 'src/a.js': code('a', 0, 10) + code('a', 0, 10) });
    assert.match(
      await text(root),
      /· src\/a\.js: duplicatedLines 0 → 20, shared with itself$/m,
    );
  });

  it('leaves a file the branch adds to the floor, but not the file it was copied from', async () => {
    const root = repo({ 'src/a.js': code('a', 0, 20) });
    const own = code('n', 0, 10);
    commit(root, { 'src/n.js': own + own });
    const alone = await check(root);
    assert.equal(alone.exitCode, 0);
    assert.deepEqual(
      alone.gate.additions.map((r) => r.key),
      ['src/n.js'],
    );
    commit(root, { 'src/n.js': code('a', 0, 10) });
    assert.deepEqual(regressed((await check(root)).gate), ['src/a.js']);
  });

  it('fails a tree over the floor, with or without a base', async () => {
    const root = repo(TRIO, { floors: { '*': { percentage: 5 } } });
    for (const env of [{}, { BASELINE_SCOPE: 'full' }]) {
      const { exitCode, gate } = await check(root, env);
      assert.equal(exitCode, 1);
      assert.equal(gate.breachCount, 1);
      assert.equal(gate.breaches[0].axis, 'percentage');
      assert.equal(gate.baseRead, env.BASELINE_SCOPE !== 'full');
    }
  });

  it('counts tolerance in lines and refuses a rise of exactly its value', async () => {
    const rises = async (tolerance) => {
      const root = repo(TRIO, tolerance && { tolerance });
      commit(root, { 'src/b.js': TRIO['src/b.js'] + code('uc', 100, 110) });
      return (await check(root)).gate.regressions.map(
        ({ head, base }) => head.duplicatedLines - base.duplicatedLines,
      );
    };
    const largest = Math.max(...(await rises()));
    assert.ok(largest > 1);
    const within = (value) => rises({ kind: 'absolute', value });
    assert.deepEqual([...new Set(await within(largest))], [largest]);
    assert.deepEqual(await within(largest + 1), []);
  });
});

describe('duplication gate — a branch that adds no code', () => {
  it('passes one that only renames files, in any order and from outside the folders', async () => {
    const root = repo({ ...TRIO, 'lib/x.js': code('ub', 100, 110) });
    // `z.js` sorts last, so jscpd pairs the trio differently than before.
    git(root, 'mv', 'src/a.js', 'src/z.js');
    git(root, 'mv', 'lib/x.js', 'src/x.js');
    git(root, 'commit', '-qm', 'refactor: move');
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 0);
    assert.deepEqual(
      gate.unchanged.map((r) => [r.key, r.renamedFrom ?? null]),
      [
        ['src/b.js', null],
        ['src/c.js', null],
        ['src/x.js', 'lib/x.js'],
        ['src/z.js', 'src/a.js'],
      ],
    );
  });

  it('follows a renamed file that also gained a copy', async () => {
    const root = repo({
      'src/a.js': code('a', 0, 40),
      'src/b.js': code('b', 0, 20),
    });
    git(root, 'mv', 'src/a.js', 'src/ä.js');
    commit(root, { 'src/ä.js': code('a', 0, 40) + code('b', 0, 10) });
    const moved = (await check(root)).gate.regressions.find(
      (r) => r.key === 'src/ä.js',
    );
    assert.equal(moved.renamedFrom, 'src/a.js');
    assert.equal(moved.base.duplicatedLines, 0);
  });

  it('passes one that only deletes code, also when a count rises by it', async () => {
    const root = repo(TRIO);
    commit(root, { 'src/a.js': null });
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 0);
    const risen = gate.unchanged.filter(
      (r) => r.head?.duplicatedLines > r.base?.duplicatedLines,
    );
    assert.deepEqual(
      risen.map((r) => r.key),
      ['src/b.js', 'src/c.js'],
      'without the file jscpd had paired them with, the two show a longer clone',
    );
  });

  it('still judges a deletion that comes with a file git does not track yet', async () => {
    const root = repo(TRIO);
    commit(root, { 'src/a.js': null });
    fs.writeFileSync(path.join(root, 'src/new.js'), 'export const n = 1;\n');
    assert.equal((await check(root)).exitCode, 4);
  });

  it('passes one that deletes a whole target folder', async () => {
    const root = repo(
      { ...TRIO, 'tools/t.js': SHARED },
      {
        targetDirs: ['src', 'tools'],
      },
    );
    commit(root, { 'tools/t.js': null });
    assert.equal((await check(root)).exitCode, 0);
  });
});

describe('duplication gate — what the verdict depends on', () => {
  it('keeps its verdict when the base branch moves on without being merged', async () => {
    const root = repo(TRIO);
    commit(root, { 'src/b.js': TRIO['src/b.js'] + code('uc', 100, 110) });
    const before = (await check(root)).gate;
    const fork = git(root, 'rev-parse', 'main');
    assert.equal(before.baseRef, fork);
    git(root, 'checkout', '-q', 'main');
    commit(root, { 'src/b.js': null, 'src/c.js': SHARED + SHARED });
    git(root, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(root, 'checkout', '-q', 'story');
    assert.deepEqual((await check(root)).gate, before);
    // The ref close and the handoff name, and the merge base itself.
    for (const BASELINE_REF of ['origin/main', 'main', fork]) {
      assert.deepEqual((await check(root, { BASELINE_REF })).gate, before);
    }
  });

  it('ignores what git ignores, submodules, and a jscpd config in the project', async () => {
    const root = repo({
      ...TRIO,
      '.gitignore': 'src/[[]gen[]]/\nsrc/built.js\n',
      '.jscpd.json': JSON.stringify({ ignore: ['**/a.js'], minTokens: 10 }),
    });
    const before = scanCheckout({ targetDirs: ['src'] }, root);
    assert.ok(before.some((r) => r.path === 'src/a.js'));
    const copy = TRIO['src/b.js'];
    for (const rel of [
      'src/[gen]/copy.js',
      'src/built.js',
      'src/sub/copy.js',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), copy);
    }
    const sub = path.join(root, 'src/sub');
    git(sub, 'init', '-q');
    git(sub, 'config', 'user.email', 'dup@example.com');
    git(sub, 'config', 'user.name', 'dup');
    git(sub, 'add', '-A');
    git(sub, 'commit', '-qm', 'chore: sub');
    commit(root, {});
    assert.equal(
      git(root, 'ls-files', '--stage', 'src/sub').slice(0, 6),
      '160000',
    );
    assert.deepEqual(scanCheckout({ targetDirs: ['src'] }, root), before);
    assert.equal((await check(root)).exitCode, 0);
  });

  it('scans the whole tree for the folder `.`, without installed packages', async () => {
    const root = repo(
      { ...TRIO, '.gitignore': 'node_modules/\n' },
      { targetDirs: ['.'] },
    );
    const installed = path.join(root, 'node_modules/dep/index.js');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, TRIO['src/b.js']);
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 0);
    assert.deepEqual(
      gate.unchanged.map((r) => r.key),
      ['src/a.js', 'src/b.js', 'src/c.js'],
    );
  });

  it('applies an absolute folder and ignore glob to both sides, whatever names them', () => {
    const real = repo(TRIO);
    const links = makeTempDir('dup-link-');
    const [root, second, third] = ['a', 'b', 'c'].map((n) => {
      fs.symlinkSync(real, path.join(links, n), 'junction');
      return path.join(links, n);
    });
    const gate = {
      targetDirs: [path.join(second, 'src')],
      ignoreGlobs: [`${third.split(path.sep).join('/')}/src/{a,z}.js`],
    };
    const headRows = scanCheckout(gate, root);
    const base = scanCommit(gate, { commit: 'main', cwd: root, headRows });
    for (const rows of [headRows, base.rows]) {
      assert.deepEqual(
        rows.map((r) => r.path),
        ['src/b.js', 'src/c.js'],
      );
    }
  });

  it('scans the default folder when the gate names none, and an appended one', async () => {
    for (const [targetDirs, folder] of [
      [undefined, 'src'],
      [{ append: ['tools'] }, 'tools'],
    ]) {
      const root = repo({ 'a.txt': '' }, { targetDirs });
      const own = code('n', 0, 10);
      commit(root, { [`${folder}/n.js`]: own + own });
      assert.deepEqual(
        (await check(root)).gate.additions.map((r) => r.key),
        [`${folder}/n.js`],
      );
    }
  });
});

describe('duplication gate — failing closed', () => {
  it('exits 3 naming full history when the checkout has no merge base', () => {
    const root = repo(TRIO);
    git(root, 'checkout', '-q', '--orphan', 'other');
    git(root, 'commit', '-qm', 'chore: root');
    for (const env of [{}, { BASELINE_REF: 'main' }]) {
      const { status, report } = cli(root, env);
      assert.equal(status, 3);
      assert.match(report.error, /no merge base.*full history.*fetch-depth: 0/);
    }
  });

  it('exits 3 when git cannot produce a file of the base tree', () => {
    const root = repo(TRIO);
    commit(root, { 'src/b.js': 'export const b = 1;\n' });
    loseBlob(root, 'main:src/b.js');
    const { status, report } = cli(root);
    assert.equal(status, 3);
    assert.match(report.error, /git checkout-index failed/);
  });

  it('exits 3 on a format jscpd does not know', () => {
    const root = repo(TRIO, { additionalFormats: ['python', 'klingon'] });
    const { status, report } = cli(root);
    assert.equal(status, 3);
    assert.match(report.error, /unknown jscpd format\(s\).*: klingon$/);
  });

  it('leaves no temp folder behind after a pass, a failure or an error', () => {
    const TMPDIR = fs.realpathSync(makeTempDir('dup-tmp-'));
    const env = { TMPDIR, TEMP: TMPDIR, TMP: TMPDIR };
    const root = repo(TRIO);
    const left = () => fs.readdirSync(TMPDIR);
    assert.equal(cli(root, env).status, 0);
    assert.deepEqual(left(), []);
    commit(root, { 'src/b.js': TRIO['src/b.js'] + code('uc', 100, 110) });
    assert.equal(cli(root, env).status, 4);
    assert.deepEqual(left(), []);
    loseBlob(root, 'main:src/c.js');
    assert.equal(cli(root, env).status, 3);
    assert.deepEqual(left(), []);
  });

  it('reads a target folder the base does not have as an empty one', async () => {
    const root = repo(
      { 'src/a.js': code('a', 0, 20) },
      {
        targetDirs: ['src', './tools/'],
      },
    );
    const own = code('t', 0, 10);
    commit(root, { 'tools/t.js': own + own });
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 0);
    assert.deepEqual(
      gate.additions.map((r) => r.key),
      ['tools/t.js'],
    );
  });
});

describe('duplication gate — an extra language', () => {
  const python = (salt) =>
    Array.from(
      { length: 10 },
      (_, i) =>
        `def ${salt}${i}(a, b):\n    c = a * ${i} + b\n    if c > ${i}:\n        return a\n    return b - c\n`,
    ).join('\n');

  it('gives Python rows only when the project asks for them', async () => {
    const files = { 'src/a.py': python('p'), 'src/b.py': python('q') };
    for (const [additionalFormats, expected] of [
      [['python'], ['src/a.py', 'src/b.py']],
      [[], []],
    ]) {
      const root = repo(files, { additionalFormats });
      commit(root, { 'src/b.py': `${python('q')}\n${python('p')}` });
      assert.deepEqual(regressed((await check(root)).gate), expected);
    }
  });
});

describe('duplication gate — accepting a rise on purpose', () => {
  const LINE = 'Baseline-refresh: duplication';
  const RISE = { 'src/b.js': TRIO['src/b.js'] + code('uc', 100, 106) };
  const LARGER = { 'src/b.js': TRIO['src/b.js'] + code('uc', 100, 110) };

  it('accepts the rises present at the commit that names the kind', async () => {
    const root = repo(TRIO);
    commit(root, RISE, 'feat: copy it', LINE);
    commit(root, { 'src/d.js': 'export const d = 1;\n' });
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 0);
    assert.equal(gate.acknowledged, true);
    assert.ok(gate.acknowledgedKeys.includes('src/b.js'));
  });

  it('does not accept a later, larger rise', async () => {
    const root = repo(TRIO);
    commit(root, RISE, 'feat: copy it', LINE);
    commit(root, LARGER);
    const { exitCode, gate } = await check(root);
    assert.equal(exitCode, 4);
    assert.ok(regressed(gate).includes('src/b.js'));
  });

  it('keeps accepting after a squash merge that keeps the body', async () => {
    const root = repo(TRIO);
    commit(root, RISE, 'feat: copy it', LINE);
    commit(root, { 'src/b.js': `${RISE['src/b.js']}export const more = 1;\n` });
    git(root, 'checkout', '-q', '-b', 'queue', 'main');
    git(root, 'merge', '-q', '--squash', 'story');
    const body = `Closes #1\n\n${LINE}\n\n_Auto-opened._`;
    git(root, 'commit', '-q', '-m', 'feat: copy it (#2)', '-m', body);
    assert.equal((await check(root)).exitCode, 0);
  });

  it('needs the line itself: neither a tagged subject nor another kind will do', async () => {
    const root = repo(TRIO);
    commit(
      root,
      RISE,
      'chore: baseline-refresh: all',
      'Baseline-refresh: crap',
    );
    assert.equal((await check(root)).exitCode, 4);
    const once = await check(root, { DUPLICATION_REFRESH: '1' });
    assert.equal(once.exitCode, 0);
  });

  it('accepts no rise of a file that had no clone at that commit', async () => {
    const root = repo({ ...TRIO, 'src/e.js': code('e', 0, 10) });
    commit(root, RISE, 'feat: copy it', LINE);
    commit(root, { 'src/f.js': code('e', 0, 10) });
    assert.deepEqual(regressed((await check(root)).gate), ['src/e.js']);
  });
});

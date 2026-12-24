/**
 * `mandrel uninstall` against what the install really writes.
 *
 * The real steps run once — `mandrel sync`, `bootstrap.js`, the `mandrel init`
 * placeholder offer — in a scratch project holding operator files, and every
 * case starts from a copy of that tree. A target the install gains without an
 * undo step therefore shows up here as a leftover, whatever the manifest says.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';

import {
  LEDGER_RELATIVE_PATH,
  readInstallLedger,
} from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import {
  STUB_MARKER,
  scaffoldDocs,
} from '../../.agents/scripts/lib/onboard/scaffold-docs.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { runUninstall } from '../../lib/cli/uninstall.js';
import { REPO_ROOT, runMandrel } from '../e2e/helpers/cli-harness.js';

// A git hook exports GIT_DIR, which would point these scratch repositories at
// the checkout under test.
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

function run(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: ENV });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}

const git = (cwd, ...args) =>
  run(cwd, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args]);

const OPERATOR_FILES = Object.freeze({
  'package.json': `${JSON.stringify(
    {
      name: 'widgets',
      version: '1.0.0',
      scripts: { test: 'vitest', prepare: 'husky' },
    },
    null,
    2,
  )}\n`,
  'AGENTS.md': '# Widgets\n\nHouse rules.\n\n\nTwo blank lines above.\n',
  '.gitignore': 'node_modules/\ndist/\n',
  '.gitattributes': '*.png binary\nbaselines/*.json text\n',
  'src/index.js': 'export {};\n',
});

/** Link the package and its runtime dependencies, as an npm install leaves them. */
function linkPackages(root) {
  const { dependencies } = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, '.agents', 'runtime-deps.json')),
  );
  const links = Object.keys(dependencies).map((name) => [
    name,
    path.join(REPO_ROOT, 'node_modules', name),
  ]);
  for (const [name, target] of [['mandrel', REPO_ROOT], ...links]) {
    const link = path.join(root, 'node_modules', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(fs.realpathSync(target), link, 'dir');
  }
}

function put(root, rel, body) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const append = (root, rel, text) =>
  fs.appendFileSync(path.join(root, rel), text);

/** Every folder and file outside `.git` and `node_modules`, with its bytes. */
function snapshot(root, dir = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(root, dir), {
    withFileTypes: true,
  })) {
    const rel = path.posix.join(dir, entry.name);
    if (rel === '.git' || rel === 'node_modules') continue;
    if (entry.isDirectory()) {
      out[`${rel}/`] = 'folder';
      snapshot(root, rel, out);
    } else {
      out[rel] = read(root, rel);
    }
  }
  return out;
}

function mandrel(root, ...args) {
  const { status, stdout, stderr } = runMandrel(root, args, { env: ENV });
  assert.equal(stderr, '');
  return { status, stdout };
}

const mergeConfig = (root) =>
  spawnSync('git', ['config', '--local', '--get-regexp', '^merge\\.'], {
    cwd: root,
    encoding: 'utf8',
    env: ENV,
  }).stdout;

let original;
let gitConfigBefore;
let installed;
let synced;

/** A private copy of the installed (or only synced) project. */
function copyOf(template) {
  const root = path.join(makeTempDir('round-trip-'), 'project');
  fs.cpSync(template, root, { recursive: true, verbatimSymlinks: true });
  return root;
}

function uninstall(root, opts = {}) {
  const lines = [];
  let code;
  const result = runUninstall({
    projectRoot: root,
    packageRoot: REPO_ROOT,
    write: (s) => lines.push(s),
    exit: (c) => {
      code = c;
    },
    ...opts,
  });
  return { ...result, code, text: lines.join('') };
}

const rowsOf = ({ rows }) =>
  rows.map(({ kind, target }) => `${kind} ${target}`);
const detailOf = ({ rows }, target) =>
  rows.find((row) => row.target === target)?.detail;

before(() => {
  synced = path.join(makeTempDir('round-trip-'), 'project');
  for (const [rel, body] of Object.entries(OPERATOR_FILES)) {
    put(synced, rel, body);
  }
  git(synced, 'init', '-q', '-b', 'main');
  git(synced, 'add', '-A');
  git(synced, 'commit', '-q', '-m', 'operator project');
  gitConfigBefore = read(synced, '.git/config');
  original = snapshot(synced);
  linkPackages(synced);
  assert.equal(mandrel(synced, 'sync').status, 0);

  installed = copyOf(synced);
  run(installed, process.execPath, [
    '.agents/scripts/bootstrap.js',
    '--assume-yes',
    '--skip-github',
    '--with-quality',
    '--with-issue-forms',
    '--owner=acme',
    '--repo=widgets',
  ]);
  assert.ok(scaffoldDocs({ root: installed }).created.length > 0);
});

describe('uninstall after a real install', () => {
  it('gives the project back exactly as it was', () => {
    const root = copyOf(installed);
    // The install really did land what this case is about.
    for (const rel of [
      '.agents/.install-manifest.json',
      '.agents/skills/workflows/mandrel-plan/SKILL.md',
      '.claude/commands/mandrel-plan.md',
      '.claude/agents/story-worker.md',
      '.codex/agents/mandrel-story-worker.toml',
      '.github/ISSUE_TEMPLATE/story.yml',
      '.github/workflows/issue-body-conformance.yml',
      '.husky/pre-commit',
      '.agentrc.json',
      'docs/architecture.md',
    ]) {
      assert.ok(exists(root, rel), `${rel} was not installed`);
    }
    assert.match(mergeConfig(root), /merge-baseline\.js/);

    const { status, stdout } = mandrel(root, 'uninstall');

    assert.equal(status, 0, stdout);
    assert.deepEqual(snapshot(root), original);
    assert.equal(
      git(root, 'status', '--porcelain', '--ignored'),
      '!! node_modules/\n',
    );
    assert.equal(mergeConfig(root), '');
    assert.equal(read(root, '.git/config'), gitConfigBefore);
    assert.doesNotMatch(stdout, /undefined/);
    assert.match(
      stdout.trimEnd().split('\n').at(-1),
      /`npm uninstall mandrel`.*install hook writes \.agents\/ back/,
    );
    const again = mandrel(root, 'uninstall');
    assert.equal(again.status, 0);
    assert.match(again.stdout, /Nothing left to uninstall/);
  });

  it('works in a checkout with no install ledger, keeping .agentrc.json', () => {
    const root = copyOf(installed);
    fs.rmSync(path.join(root, LEDGER_RELATIVE_PATH));
    const result = uninstall(root);
    assert.equal(result.code, 0);
    const { '.agentrc.json': agentrc, ...rest } = snapshot(root);
    assert.deepEqual(rest, original);
    assert.equal(agentrc, read(installed, '.agentrc.json'));
    assert.match(detailOf(result, '.agentrc.json'), /delete it yourself/);
    assert.ok(rowsOf(result).includes('manual GitHub'));
    assert.doesNotMatch(result.text, /undefined/);
  });

  it('works in a project that only ever ran sync', () => {
    const root = copyOf(synced);
    put(root, '.agentrc.json', '{}\n');
    const result = uninstall(root);
    assert.equal(result.code, 0);
    assert.deepEqual(snapshot(root), { ...original, '.agentrc.json': '{}\n' });
    assert.match(detailOf(result, '.agentrc.json'), /delete it yourself/);
  });

  it('a dry run lists exactly what the real run does, and changes nothing', () => {
    const root = copyOf(installed);
    put(root, '.env', 'TOKEN=x\n');
    put(root, '.agents/local/notes.md', 'mine\n');
    append(root, '.agents/instructions.md', 'edited\n');
    const tree = snapshot(root);
    const config = read(root, '.git/config');

    const dry = uninstall(root, { dryRun: true });

    assert.equal(dry.code, 0);
    assert.match(dry.text, /dry run/i);
    assert.deepEqual(snapshot(root), tree);
    assert.equal(read(root, '.git/config'), config);
    assert.deepEqual(rowsOf(dry), rowsOf(uninstall(root)));
  });

  it('reads a ledger written by 2.148.0', () => {
    const root = copyOf(installed);
    const target = (phaseGroup, name, reversible = true, extra = {}) => ({
      phaseGroup,
      target: name,
      action: 'merge',
      reversible,
      ...extra,
    });
    const seeded = { executedAction: 'seeded' };
    const old = {
      schemaVersion: 2,
      appliedAt: '2026-12-24T00:00:00.000Z',
      repo: 'acme/widgets',
      approvedGroups: ['ide-wiring', 'quality-gates', 'repo-config'],
      entries: [
        target('ide-wiring', 'AGENTS.md'),
        target('ide-wiring', '.claude/commands'),
        target('ide-wiring', '.gitignore'),
        target('repo-config', '.git', false),
        target('repo-config', 'package.json'),
        target('repo-config', '.agentrc.json', true, seeded),
        target('repo-config', '.github/ISSUE_TEMPLATE'),
        target('quality-gates', '.husky/pre-commit'),
        target('quality-gates', 'package.json'),
        target('quality-gates', '.gitattributes'),
        target('github-admin', 'acme/widgets labels', false),
      ],
    };
    put(root, '.agents/.install-manifest.json', JSON.stringify(old));
    const result = uninstall(root);
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.text, /undefined/);
    // That version recorded no hash, so nothing shows the file is unedited.
    const { '.agentrc.json': agentrc, ...rest } = snapshot(root);
    assert.ok(agentrc);
    assert.deepEqual(rest, original);
    assert.ok(rowsOf(result).includes('manual acme/widgets labels'));
  });
});

describe('what the operator wrote survives', () => {
  const cases = {
    'a command': ['.claude/commands/mine.md', '# Mine\n'],
    'an agent': ['.claude/agents/mine.md', '# Mine\n'],
    'a Codex agent': ['.codex/agents/mandrel-mine.toml', 'name = "mine"\n'],
    'a skill in the generated folder': [
      '.agents/skills/workflows/mine/SKILL.md',
      '# Mine\n',
    ],
    'an addition in the local zone': ['.agents/local/rules/mine.md', 'mine\n'],
    'a local override in .agents/': ['.agents/instructions.local.md', 'mine\n'],
    'a local config override': ['.agentrc.local.json', '{}\n'],
    'a file added to .agents/': ['.agents/rules/mine.md', 'mine\n'],
    'a changed .agents/ file': ['.agents/rules/testing-standards.md', 'mine\n'],
    'an edited .agentrc.json': ['.agentrc.json', '{ "mine": true }\n'],
    'an edited issue form': ['.github/ISSUE_TEMPLATE/story.yml', 'name: x\n'],
    'an edited conformance workflow': [
      '.github/workflows/issue-body-conformance.yml',
      'name: x\n',
    ],
    'a placeholder being written': [
      'docs/architecture.md',
      `${STUB_MARKER}\nmine\n`,
    ],
  };
  let root;
  let result;

  before(() => {
    root = copyOf(installed);
    for (const [rel, body] of Object.values(cases)) put(root, rel, body);
    append(root, '.gitignore', 'coverage/\n');
    append(root, '.gitattributes', '*.lock -diff\n');
    append(root, '.husky/pre-commit', 'npm run mine\n');
    const pkg = JSON.parse(read(root, 'package.json'));
    pkg.scripts.bootstrap = 'mine';
    pkg.scripts.mine = 'echo';
    put(root, 'package.json', `${JSON.stringify(pkg, null, '\t')}\n`);
    result = uninstall(root);
    assert.equal(result.code, 0, result.text);
  });

  for (const [what, [rel, body]] of Object.entries(cases)) {
    it(`${what}, listed once with the reason`, () => {
      assert.equal(read(root, rel), body);
      const listed = rel.startsWith('.agents/local/') ? '.agents/local/' : rel;
      const rows = result.rows.filter((row) => row.target === listed);
      assert.equal(rows.length, 1, listed);
      assert.equal(rows[0].kind, 'kept');
      assert.ok(rows[0].detail.length > 0);
    });
  }

  it('an ignore line, an attribute, a hook line, npm scripts and prepare', () => {
    assert.equal(
      read(root, '.gitignore'),
      `${OPERATOR_FILES['.gitignore']}coverage/\n`,
    );
    assert.equal(
      read(root, '.gitattributes'),
      `${OPERATOR_FILES['.gitattributes']}*.lock -diff\n`,
    );
    assert.equal(read(root, '.husky/pre-commit'), 'npm run mine\n');
    assert.equal(
      read(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'widgets',
          version: '1.0.0',
          scripts: {
            test: 'vitest',
            prepare: 'husky',
            bootstrap: 'mine',
            mine: 'echo',
          },
        },
        null,
        '\t',
      )}\n`,
    );
    assert.equal(read(root, 'AGENTS.md'), OPERATOR_FILES['AGENTS.md']);
  });

  it('and nothing of Mandrel is left beside it', () => {
    const operator = new Set([
      ...Object.keys(original),
      ...Object.values(cases).map(([rel]) => rel),
      '.husky/pre-commit',
    ]);
    const left = Object.keys(snapshot(root)).filter(
      (rel) => !rel.endsWith('/') && !operator.has(rel),
    );
    assert.deepEqual(left, []);
  });
});

describe('refusals and failures leave the project resumable', () => {
  it('drops the ignore rules after every other file, and the ledger last', () => {
    const { rows } = uninstall(copyOf(installed));
    const reverted = rows.filter((row) => row.kind === 'reverted');
    assert.deepEqual(
      reverted.slice(-2).map((row) => row.target),
      ['.gitignore', '.agents/.install-manifest.json'],
    );
  });

  it('stops on an .agents/ from another version, naming both', () => {
    const root = copyOf(installed);
    put(root, '.agents/.mandrel-version', '1.2.3\n');
    const tree = snapshot(root);
    const { code, text, refused } = uninstall(root);
    const { version } = JSON.parse(read(REPO_ROOT, 'package.json'));
    assert.equal(code, 1);
    assert.equal(refused, true);
    for (const part of ['1.2.3', version, 'npx mandrel sync']) {
      assert.ok(text.includes(part), part);
    }
    assert.deepEqual(snapshot(root), tree);
  });

  it('stops on payload with no version marker', () => {
    const root = copyOf(synced);
    fs.rmSync(path.join(root, '.agents/.mandrel-version'));
    const { code, text } = uninstall(root);
    assert.equal(code, 1);
    assert.match(text, /an unrecorded Mandrel version/);
    assert.ok(exists(root, '.agents/instructions.md'));
  });

  it('keeps the ledger and the ignore rules after a failure, then resumes', () => {
    const root = copyOf(installed);
    const good = read(root, 'package.json');
    put(root, 'package.json', '{ broken');
    const first = uninstall(root);
    assert.equal(first.code, 1);
    assert.equal(first.failedCount, 1);
    assert.match(detailOf(first, 'package.json'), /could not be undone/);
    assert.ok(readInstallLedger(root));
    assert.equal(read(root, '.gitignore'), read(installed, '.gitignore'));
    assert.ok(!exists(root, '.agents/instructions.md'));

    put(root, 'package.json', good);
    assert.equal(uninstall(root).code, 0);
    assert.deepEqual(snapshot(root), original);
    const last = uninstall(root);
    assert.equal(last.code, 0);
    assert.match(last.text, /Nothing left to uninstall/);
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { gitSpawn } from '../../../../.agents/scripts/lib/git-utils.js';
import {
  readDiff,
  stubbedPaths,
} from '../../../../.agents/scripts/lib/orchestration/review-providers/generated-diff.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';

const SRC = 'diff --git a/src/a.js b/src/a.js\n+const a = 1;\n';
const GEN =
  'diff --git a/lib/generated/v.js b/lib/generated/v.js\n+minified();\n';
const DIFF = `${SRC}${GEN}`;
const RANGE = { baseRef: 'origin/main', headRef: 'story-1' };

/**
 * `git diff` answers `diff`; `git check-attr` marks `generated` true and
 * every other path unspecified, unless `attr` overrides the whole reply.
 */
function git({ diff = DIFF, generated = [], attr, calls = [] } = {}) {
  return (cwd, ...args) => {
    calls.push({ cwd, args });
    if (args[0] === 'diff') return { status: 0, stdout: diff, stderr: '' };
    if (attr) return attr;
    const stdout = args
      .slice(args.indexOf('--') + 1)
      .map(
        (p) =>
          `${p}\0linguist-generated\0${generated.includes(p) ? 'true' : 'unspecified'}\0`,
      )
      .join('');
    return { status: 0, stdout, stderr: '' };
  };
}

test('a linguist-generated file is reduced to a one-line stub', () => {
  const calls = [];
  const result = readDiff(
    git({ generated: ['lib/generated/v.js'], calls }),
    RANGE,
    '/repo',
  );
  assert.equal(
    result.text,
    `${SRC}diff --git a/lib/generated/v.js b/lib/generated/v.js\n[generated file: changed, content omitted from review]\n`,
  );
  assert.deepEqual(result.omitted, ['lib/generated/v.js']);
  assert.deepEqual(calls, [
    { cwd: '/repo', args: ['diff', '--no-color', 'origin/main...story-1'] },
    {
      cwd: '/repo',
      args: [
        'check-attr',
        '-z',
        'linguist-generated',
        '--',
        'src/a.js',
        'lib/generated/v.js',
      ],
    },
  ]);
});

test('the bare `set` form of the attribute counts as generated', () => {
  const attr = {
    status: 0,
    stdout: 'src/a.js\0linguist-generated\0set\0',
    stderr: '',
  };
  assert.deepEqual(readDiff(git({ diff: SRC, attr }), RANGE, '/r').omitted, [
    'src/a.js',
  ]);
});

test('nothing generated leaves the diff byte-identical', () => {
  assert.deepEqual(readDiff(git(), RANGE, '/r'), { text: DIFF, omitted: [] });
});

test('a failed attribute lookup keeps the whole diff', () => {
  const attr = { status: 128, stdout: '', stderr: 'boom' };
  assert.deepEqual(readDiff(git({ attr }), RANGE, '/r'), {
    text: DIFF,
    omitted: [],
  });
});

test('a diff with no file sections makes no attribute lookup', () => {
  const calls = [];
  assert.deepEqual(readDiff(git({ diff: '\n', calls }), RANGE, '/r'), {
    text: '\n',
    omitted: [],
  });
  assert.equal(calls.length, 1);
});

test('a failed git diff is a reason, not a diff', () => {
  const gitSpawnFn = () => ({ status: 128, stdout: '', stderr: 'bad rev' });
  assert.deepEqual(readDiff(gitSpawnFn, RANGE, '/r'), {
    reason: 'git diff origin/main...story-1 failed: bad rev',
  });
});

const STUB = '[generated file: changed, content omitted from review]';

/** A project dir with a valid `.agentrc.json`; `quality` lands in delivery. */
function project({ quality, agentRoot = '.agents' } = {}) {
  const root = makeTempDir('stub-classes-');
  const config = {
    project: { paths: { agentRoot, docsRoot: 'docs', tempRoot: 'temp' } },
    ...(quality ? { delivery: { quality } } : {}),
  };
  fs.writeFileSync(path.join(root, '.agentrc.json'), JSON.stringify(config));
  return root;
}

function sections(files) {
  return files.map((f) => `diff --git a/${f} b/${f}\n+changed\n`).join('');
}

test('baselines at the root and at a configured baselinePath are stubbed with no attribute rule', () => {
  const cwd = project({
    quality: { gates: { crap: { baselinePath: 'metrics/crap.json' } } },
  });
  const files = ['src/a.js', 'baselines/coverage.json', 'metrics/crap.json'];
  const result = readDiff(git({ diff: sections(files) }), RANGE, cwd);
  assert.deepEqual(result.omitted, files.slice(1));
  assert.ok(result.text.includes(`metrics/crap.json\n${STUB}\n`));
  assert.ok(result.text.includes('src/a.js\n+changed\n'));
});

test('lockfiles at any depth are stubbed, with no call past the attribute lookup', () => {
  const locks = [
    'package-lock.json',
    'web/pnpm-lock.yaml',
    'a/b/yarn.lock',
    'py/requirements.lock',
  ];
  const calls = [];
  const diff = sections(['src/a.js', ...locks]);
  const result = readDiff(git({ diff, calls }), RANGE, project());
  assert.deepEqual(result.omitted, locks);
  assert.deepEqual(
    calls.map((c) => c.args[0]),
    ['diff', 'check-attr'],
  );
});

test('a failed attribute lookup leaves the other classes stubbing', () => {
  const attr = { status: 128, stdout: '', stderr: 'boom' };
  const diff = sections(['src/a.js', 'baselines/crap.json', 'yarn.lock']);
  assert.deepEqual(readDiff(git({ diff, attr }), RANGE, project()).omitted, [
    'baselines/crap.json',
    'yarn.lock',
  ]);
});

test('a failed head-tree read leaves agentRoot whole and still stubs a lockfile', () => {
  const gitSpawnFn = (_cwd, verb) =>
    verb === 'ls-tree'
      ? { status: 128, stdout: '', stderr: 'bad ref' }
      : { status: 0, stdout: '' };
  const stubbed = stubbedPaths(['.agents/a.md', 'yarn.lock'], {
    cwd: '/r',
    gitSpawnFn,
    headRef: 'story-1',
    readContext: () => ({
      baselinePaths: new Set(),
      agentRoot: '.agents',
      payloadDir: () => '/payload',
    }),
  });
  assert.deepEqual([...stubbed], ['yarn.lock']);
});

test('a throwing config read leaves agentRoot whole and still stubs a lockfile', () => {
  const stubbed = stubbedPaths(['.agents/a.md', 'yarn.lock'], {
    cwd: '/r',
    gitSpawnFn: () => ({ status: 0, stdout: '' }),
    headRef: 'story-1',
    readContext: () => ({
      baselinePaths: new Set(),
      agentRoot: '.agents',
      payloadDir: () => {
        throw new Error('unreadable');
      },
    }),
  });
  assert.deepEqual([...stubbed], ['yarn.lock']);
});

/**
 * A repo whose `story` branch changes six agentRoot files against `main`;
 * `payload` writes the installed package's `.agents/` beside it.
 */
function payloadRepo({ install = true } = {}) {
  const repo = project();
  const run = (...args) => {
    const res = gitSpawn(repo, ...args);
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  };
  const put = (dir, file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 'T');
  run('config', 'commit.gpgsign', 'false');
  put(repo, '.gitignore', 'node_modules\n');
  for (const f of ['same.md', 'edited.md', 'gone.md', 'kept.md']) {
    put(repo, `.agents/${f}`, 'old\n');
  }
  run('add', '-A');
  run('commit', '-q', '-m', 'base');
  run('checkout', '-q', '-b', 'story');
  put(repo, '.agents/same.md', 'shipped\n');
  put(repo, '.agents/edited.md', 'consumer edit\n');
  fs.rmSync(path.join(repo, '.agents/gone.md'));
  fs.rmSync(path.join(repo, '.agents/kept.md'));
  put(repo, '.agents/local/zone.md', 'shipped\n');
  put(repo, '.agents/rules/x.local.md', 'shipped\n');
  run('add', '-A');
  run('commit', '-q', '-m', 'story');
  if (install) {
    const pkg = path.join(repo, 'node_modules', 'mandrel');
    put(pkg, 'package.json', '{"name":"mandrel","version":"1.0.0"}');
    for (const f of [
      'same.md',
      'edited.md',
      'kept.md',
      'local/zone.md',
      'rules/x.local.md',
    ]) {
      put(pkg, `.agents/${f}`, 'shipped\n');
    }
  }
  return repo;
}

const STORY = { baseRef: 'main', headRef: 'story' };

test('an unmodified payload file and a payload deletion are stubbed; edits, the local zone and deletions the payload keeps are whole', () => {
  const result = readDiff(gitSpawn, STORY, payloadRepo());
  assert.deepEqual(result.omitted, ['.agents/gone.md', '.agents/same.md']);
  assert.ok(result.text.includes('consumer edit'));
  assert.ok(result.text.includes('.agents/local/zone.md'));
  assert.match(result.text, /\.agents\/rules\/x\.local\.md\n(?!\[generated)/);
});

test('with no installed package every agentRoot file is reviewed whole', () => {
  const result = readDiff(gitSpawn, STORY, payloadRepo({ install: false }));
  assert.deepEqual(result.omitted, []);
});

test('a package root that resolves to the project itself stubs nothing', () => {
  const repo = payloadRepo({ install: false });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"mandrel"}');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.symlinkSync(repo, path.join(repo, 'node_modules', 'mandrel'), 'dir');
  assert.deepEqual(readDiff(gitSpawn, STORY, repo).omitted, []);
});

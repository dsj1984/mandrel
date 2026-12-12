import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import {
  assertNoSecrets,
  assertWithinContext,
  estimateTokens,
  listTrackedFiles,
  selectPayload,
  selectSource,
} from '../../../.agents/scripts/lib/outside-review/payload.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../../fixtures/git-fixture.js';

// Assembled at run time so no secret-shaped literal sits in this file.
const FAKE_TOKEN = ['sk', 'a1B2'.repeat(8)].join('-');
const FAKE_PEM = `-----BEGIN RSA ${'PRIVATE'} KEY-----`;

const FILES = {
  '.gitignore': 'ignored.js\n',
  '.env': 'TOKEN=1\n',
  '.env.example': 'TOKEN=\n',
  'package-lock.json': '{}\n',
  'sub/yarn.lock': '\n',
  'src/a.js': 'export const a = 1;\n',
  'src/b.js': 'import { a } from "./a.js";\nexport const b = a;\n',
  'src/a.test.js': 'import "./a.js";\n',
  'src/__tests__/covers-b.js': "import { b } from '../b.js';\n",
  'src/__tests__/unrelated.js': "import { a } from '../a.js';\n",
  'tests/a.spec.ts': 'test("a");\n',
  'docs/big.md': 'x'.repeat(256 * 1024 + 1),
  'assets/blob.bin': 'ab\u0000cd',
};

let template;
before(() => {
  template = makeGitTemplate({ prefix: 'outside-payload-', files: FILES });
});

function payloadOf(root, exclude) {
  return selectPayload({ root, tracked: listTrackedFiles(root), exclude });
}

describe('payload selection', () => {
  it('lists only tracked files, so nothing gitignored is a candidate', () => {
    const root = copyGitRepo(template);
    writeFiles(root, { 'ignored.js': 'x', 'untracked.js': 'y' });
    const tracked = listTrackedFiles(root);
    assert.ok(tracked.includes('src/a.js'));
    assert.ok(!tracked.includes('ignored.js'));
    assert.ok(!tracked.includes('untracked.js'));
    assert.deepEqual(tracked, [...tracked].sort());
  });

  it('always excludes env files, lockfiles, NUL-byte files and oversize files', () => {
    const { files, excluded } = payloadOf(template);
    const reasons = Object.fromEntries(excluded.map((e) => [e.path, e.reason]));
    assert.deepEqual(reasons, {
      '.env': 'env file',
      '.env.example': 'env file',
      'package-lock.json': 'lockfile',
      'sub/yarn.lock': 'lockfile',
      'docs/big.md': 'over 256 KiB',
      'assets/blob.bin': 'binary (NUL byte)',
    });
    const paths = files.map((f) => f.path);
    assert.ok(paths.includes('src/a.js'));
    assert.ok(paths.includes('.gitignore'));
    assert.equal(files.find((f) => f.path === 'src/a.js').bytes, 20);
  });

  it('applies --exclude globs', () => {
    const { files, excluded } = payloadOf(template, ['src/__tests__/**']);
    assert.ok(!files.some((f) => f.path.startsWith('src/__tests__/')));
    assert.ok(
      excluded.some(
        (e) =>
          e.path === 'src/__tests__/covers-b.js' && e.reason === '--exclude',
      ),
    );
  });

  it('reports a tracked file missing from disk instead of throwing', () => {
    const { excluded } = selectPayload({
      root: template,
      tracked: ['src/a.js', 'never-existed.js'],
    });
    assert.ok(
      excluded.some(
        (e) => e.path === 'never-existed.js' && e.reason === 'unreadable',
      ),
    );
  });
});

describe('scope', () => {
  const select = (root, scope, since = null) =>
    selectSource({ root, files: payloadOf(root).files, scope, since }).map(
      (f) => f.path,
    );

  it('selects nothing for the default full scope', () => {
    assert.deepEqual(select(template, 'full'), []);
  });

  it('adds a scoped file with its name-paired and importing tests', () => {
    assert.deepEqual(select(template, 'src/a.js'), [
      'src/__tests__/unrelated.js',
      'src/a.js',
      'src/a.test.js',
      'tests/a.spec.ts',
    ]);
    assert.deepEqual(select(template, 'src/b.js'), [
      'src/__tests__/covers-b.js',
      'src/b.js',
    ]);
  });

  it('selects the files changed since a ref', () => {
    const root = copyGitRepo(template);
    writeFiles(root, { 'src/b.js': 'export const b = 2;\n' });
    runGit(root, 'add', '-A');
    runGit(root, 'commit', '-q', '--no-verify', '-m', 'change b');
    assert.deepEqual(select(root, 'full', 'HEAD~1'), [
      'src/__tests__/covers-b.js',
      'src/b.js',
    ]);
    assert.throws(() => select(root, 'full', '--output=x'), /not a git ref/);
    assert.throws(() => select(root, 'full', 'no-such-ref'), /git diff failed/);
  });

  it('selects changed files when run below the repository top level', () => {
    const root = copyGitRepo(template);
    writeFiles(root, {
      'src/b.js': 'export const b = 2;\n',
      'package-lock.json': '{"v":2}\n',
    });
    runGit(root, 'add', '-A');
    runGit(root, 'commit', '-q', '--no-verify', '-m', 'change b');
    assert.deepEqual(select(`${root}/src`, 'full', 'HEAD~1'), [
      '__tests__/covers-b.js',
      'b.js',
    ]);
  });
});

describe('secret scan', () => {
  it('names path:line for each hit and never the matched text', () => {
    const segments = [
      {
        path: 'src/keys.js',
        line: 1,
        text: `const a = 1;\nconst k = "${FAKE_TOKEN}";`,
      },
      { path: 'deploy/id', line: 40, text: FAKE_PEM },
      { path: 'src/clean.js', line: 1, text: 'export const ok = true;' },
    ];
    assert.throws(
      () => assertNoSecrets(segments),
      (err) => {
        assert.match(err.message, /src\/keys\.js:2, deploy\/id:40/);
        assert.ok(!err.message.includes(FAKE_TOKEN));
        assert.ok(!err.message.includes('PRIVATE'));
        return true;
      },
    );
    assert.doesNotThrow(() => assertNoSecrets([segments[2]]));
  });

  it('recognises the common provider token prefixes', () => {
    const tokens = [
      ['ghp', 'A'.repeat(36)].join('_'),
      ['github', 'pat', 'A'.repeat(30)].join('_'),
      `AKIA${'B'.repeat(16)}`,
      `AIza${'c'.repeat(35)}`,
      ['xoxb', '1234567890', 'abcdef'].join('-'),
    ];
    for (const token of tokens) {
      assert.throws(
        () => assertNoSecrets([{ path: 'f', line: 7, text: `x = ${token}` }]),
        /matched at f:7\./,
        token.slice(0, 6),
      );
    }
  });
});

describe('size', () => {
  it('estimates tokens as characters divided by four', () => {
    assert.equal(estimateTokens('a'.repeat(400)), 100);
    assert.equal(estimateTokens('abc'), 1);
  });

  it('refuses a payload over 60% of the context, stating both numbers', () => {
    assert.doesNotThrow(() => assertWithinContext(600, 1000));
    assert.throws(
      () => assertWithinContext(601, 1000),
      /about 601 tokens, over the 600-token limit \(60% of a 1000-token context\)/,
    );
  });
});

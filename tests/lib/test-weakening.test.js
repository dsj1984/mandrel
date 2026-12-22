import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import { checkTestWeakening } from '../../.agents/scripts/check-test-weakening.js';
import { changeSetLacksSiblingTest } from '../../.agents/scripts/lib/audit-suite/selector.js';
import {
  formatFindings,
  isTestFile,
  readDeclaredWeakenings,
  scanTestWeakening,
  testWeakeningPromptClause,
} from '../../.agents/scripts/lib/test-weakening.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../fixtures/git-fixture.js';

const TWO_ASSERTS = [
  "import assert from 'node:assert/strict';",
  "test('adds', () => {",
  '  assert.equal(add(1, 1), 2);',
  '  assert.equal(add(2, 2), 4);',
  '});',
  '',
].join('\n');

const BASE_FILES = {
  'src/add.js': 'export const add = (a, b) => a + b;\n',
  'src/sub.js': 'export const sub = (a, b) => a - b;\n',
  'tests/add.test.js': TWO_ASSERTS,
  'tests/sub.test.js': "test('subs', () => {\n  assert.ok(sub);\n});\n",
  'features/login.feature':
    'Feature: login\n  Scenario: ok\n    Then it works\n',
};

let template;
before(() => {
  template = makeGitTemplate({ prefix: 'test-weakening-', files: BASE_FILES });
});

/**
 * A repo on branch `work` with one commit on top of `main`: `files` written,
 * `remove` deleted, `message` (trailers included) as its message.
 */
function branchWith({ files = {}, remove = [], message = 'work' } = {}) {
  const root = copyGitRepo(template);
  runGit(root, 'checkout', '-q', '-b', 'work');
  writeFiles(root, files);
  for (const file of remove) runGit(root, 'rm', '-q', file);
  runGit(root, 'add', '-A');
  runGit(root, 'commit', '-q', '--no-verify', '-m', message);
  return root;
}

const scan = (root) => scanTestWeakening({ cwd: root, base: 'main' });
const kinds = (result) => result.findings.map((f) => `${f.path} ${f.kind}`);

describe('scanTestWeakening — the three kinds', () => {
  it('flags an added skip marker, a deleted test whose source remains and stripped assertions', () => {
    const root = branchWith({
      files: {
        'tests/add.test.js': TWO_ASSERTS.replace(
          "test('adds'",
          "test.skip('adds'",
        ),
        'tests/sub.test.js': "test('subs', () => {});\n",
        'features/login.feature':
          'Feature: login\n  @skip\n  Scenario: ok\n    Then it works\n',
      },
    });
    assert.deepEqual(kinds(scan(root)).sort(), [
      'features/login.feature skipped',
      'tests/add.test.js skipped',
      'tests/sub.test.js stripped',
    ]);
  });

  it('flags a skip, todo or only option on a test call', () => {
    for (const call of [
      "test('b', { skip: true }, () => {});",
      "it(\n  'it\\'s (b)',\n  { timeout: 5, skip: 'later' },\n  () => {},\n);",
      'test(`it\'s "b"`, { todo: true });',
      'describe(name, { only: true }, () => {});',
      'test({ skip: true }, () => {});',
      "test('b ' + name(1), { skip: true }, () => {});",
      "test(['b', 'c'].join(), { skip: true }, () => {});",
    ]) {
      const root = branchWith({
        files: { 'tests/add.test.js': `${TWO_ASSERTS}${call}\n` },
      });
      assert.deepEqual(kinds(scan(root)), ['tests/add.test.js skipped'], call);
    }
  });

  it('flags a test removed while its source file remains', () => {
    const root = branchWith({ remove: ['tests/sub.test.js'] });
    assert.deepEqual(kinds(scan(root)), ['tests/sub.test.js deleted']);
  });

  it('flags a test renamed out of the test-file pattern as deleted', () => {
    const root = copyGitRepo(template);
    runGit(root, 'checkout', '-q', '-b', 'work');
    runGit(root, 'mv', 'tests/sub.test.js', 'src/sub.test.js.bak');
    runGit(root, 'commit', '-q', '--no-verify', '-m', 'rename out');
    assert.deepEqual(kinds(scan(root)), ['tests/sub.test.js deleted']);
  });

  it('flags a test renamed inside its test directory to a name the runner skips', () => {
    const root = copyGitRepo(template);
    runGit(root, 'checkout', '-q', '-b', 'work');
    runGit(root, 'mv', 'tests/sub.test.js', 'tests/sub.test.js.bak');
    runGit(root, 'commit', '-q', '--no-verify', '-m', 'rename out');
    assert.deepEqual(kinds(scan(root)), ['tests/sub.test.js deleted']);
  });

  it('formats each finding with its file, kind and clearing trailer', () => {
    const root = branchWith({ remove: ['tests/sub.test.js'] });
    const [line] = formatFindings(scan(root).findings);
    assert.match(line, /^tests\/sub\.test\.js: deleted /);
    assert.ok(line.includes('Test-weakening: tests/sub.test.js — <reason>'));
  });
});

describe('scanTestWeakening — what raises nothing', () => {
  it('a renamed test file', () => {
    const root = copyGitRepo(template);
    runGit(root, 'checkout', '-q', '-b', 'work');
    runGit(root, 'mv', 'tests/add.test.js', 'tests/add-renamed.test.js');
    runGit(root, 'commit', '-q', '--no-verify', '-m', 'rename');
    assert.deepEqual(scan(root).findings, []);
  });

  it("a skip key in an object that is not a test call's options", () => {
    const root = branchWith({
      files: {
        'tests/add.test.js': `${TWO_ASSERTS}const hit = () => ({ skip: true, reason: 'x' });\nrun('a', { only: true });\ntest('c', () => ({ skip: true }));\n`,
      },
    });
    assert.deepEqual(scan(root).findings, []);
  });

  it('assertions moved to another changed test file', () => {
    const root = branchWith({
      files: {
        'tests/add.test.js': [
          "test('adds', () => {",
          '  assert.equal(add(1, 1), 2);',
          '});',
          '',
        ].join('\n'),
        'tests/add-more.test.js': [
          "test('adds more', () => {",
          '  assert.equal(add(2, 2), 4);',
          '});',
          '',
        ].join('\n'),
      },
    });
    assert.deepEqual(scan(root).findings, []);
  });

  it('a test deleted together with its source file', () => {
    const root = branchWith({ remove: ['tests/sub.test.js', 'src/sub.js'] });
    assert.deepEqual(scan(root).findings, []);
  });
});

describe('scanTestWeakening — Test-weakening declarations', () => {
  const weakened = { 'tests/sub.test.js': "test('subs', () => {});\n" };

  it('a trailer with a reason clears that path', () => {
    const root = branchWith({
      files: weakened,
      message:
        'work\n\nTest-weakening: tests/sub.test.js — the assertion moved into a fixture check',
    });
    const result = scan(root);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.declared, [
      {
        path: 'tests/sub.test.js',
        reason: 'the assertion moved into a fixture check',
      },
    ]);
  });

  it('a trailer clears a path that contains whitespace', () => {
    const root = branchWith({
      files: { 'tests/my sub.test.js': "test('x', () => {});\n" },
      remove: ['tests/sub.test.js'],
      message:
        'work\n\nTest-weakening: tests/sub.test.js — merged into my sub\nTest-weakening: tests/my sub.test.js — new file',
    });
    assert.deepEqual(scan(root).findings, []);
    assert.ok(
      scan(root).declared.some((d) => d.path === 'tests/my sub.test.js'),
    );
  });

  it('a line clears its path wherever it starts one in the message', () => {
    const line = 'Test-weakening: tests/sub.test.js — covered elsewhere';
    for (const body of [
      `${line}\n\nCo-Authored-By: A <a@example.com>`,
      `${line}\n\nBREAKING CHANGE: sub is gone`,
      `${line}\nBREAKING CHANGE: sub is gone`,
      `BREAKING CHANGE: sub is gone\n${line}`,
    ]) {
      const root = branchWith({ files: weakened, message: `work\n\n${body}` });
      assert.deepEqual(scan(root).findings, [], body);
    }
  });

  it('a trailer with no reason, or for another path, clears nothing', () => {
    for (const trailer of [
      'Test-weakening: tests/sub.test.js',
      'Test-weakening: tests/sub.test.js\n\nCo-Authored-By: A <a@example.com>',
      'See Test-weakening: tests/sub.test.js — not at the line start',
      'Test-weakening: tests/add.test.js — unrelated',
    ]) {
      const root = branchWith({
        files: weakened,
        message: `work\n\n${trailer}`,
      });
      assert.deepEqual(kinds(scan(root)), ['tests/sub.test.js stripped']);
    }
  });

  it('readDeclaredWeakenings reads the range and answers [] when git fails', () => {
    const root = branchWith({
      files: weakened,
      message: 'work\n\nTest-weakening: tests/sub.test.js — covered elsewhere',
    });
    assert.deepEqual(readDeclaredWeakenings(root, 'main', 'work'), [
      { path: 'tests/sub.test.js', reason: 'covered elsewhere' },
    ]);
    assert.deepEqual(readDeclaredWeakenings(root, 'nope', 'work'), []);
  });
});

describe('isTestFile — the one test-file predicate', () => {
  it('recognises test names, test directories and features; the selector reuses it', () => {
    for (const f of [
      'a.test.js',
      'src/b.spec.ts',
      'tests/x.js',
      'pkg/__tests__/y.mjs',
      'e2e/login.feature',
    ]) {
      assert.equal(isTestFile(f), true, f);
    }
    for (const f of ['src/a.js', 'docs/testing.md', 'src/contest.js']) {
      assert.equal(isTestFile(f), false, f);
    }
    assert.equal(
      changeSetLacksSiblingTest(['src/a.js', 'tests/a.test.js']),
      false,
    );
  });
});

describe('testWeakeningPromptClause', () => {
  it('names a loosened test as blocking and lists declarations as claims', () => {
    assert.match(
      testWeakeningPromptClause(),
      /loosens so that changed behavior passes is a blocking bug/,
    );
    const clause = testWeakeningPromptClause([
      { path: 'tests/a.test.js', reason: 'flaky upstream' },
    ]);
    assert.match(clause, /claim to check, not a waiver/);
    assert.ok(clause.includes('- tests/a.test.js: flaky upstream'));
  });
});

describe('check-test-weakening CLI', () => {
  const io = () => {
    const buf = { out: '', err: '' };
    return {
      buf,
      out: (s) => {
        buf.out += s;
      },
      err: (s) => {
        buf.err += s;
      },
    };
  };
  const config = { project: { baseBranch: 'main' } };

  it('exits 0 on a clean branch, 1 naming each finding, 2 on a git failure', () => {
    const clean = branchWith({
      files: { 'src/add.js': 'export const add = 1;\n' },
    });
    const a = io();
    assert.equal(
      checkTestWeakening(['--base', 'main'], { cwd: clean, config, ...a }),
      0,
    );
    assert.match(a.buf.out, /ok — no undeclared test weakening/);

    const weak = branchWith({ remove: ['tests/sub.test.js'] });
    const b = io();
    assert.equal(
      checkTestWeakening(['--base', 'main'], { cwd: weak, config, ...b }),
      1,
    );
    assert.match(b.buf.err, /tests\/sub\.test\.js: deleted/);

    const c = io();
    assert.equal(
      checkTestWeakening(['--base', 'no-such-ref'], {
        cwd: weak,
        config,
        ...c,
      }),
      2,
    );
  });
});

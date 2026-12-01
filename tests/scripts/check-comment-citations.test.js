// The shipped comment-citation checker: block-aware matching, the shortcut
// exemption, the test-file scope, external ids, staged mode and install
// detection from delivery.handoff.firstChecks.

import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import { checkCommentCitations } from '../../.agents/scripts/check-comment-citations.js';
import {
  citationPatterns,
  commentRulesSentence,
  findCitations,
  scanCommentCitations,
  scanKind,
} from '../../.agents/scripts/lib/comment-citations.js';
import { commentCitationInstall } from '../../.agents/scripts/lib/config/comment-citation-install.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../fixtures/git-fixture.js';

const BASE_FILES = {
  'src/kept.js':
    '// carries an old Story #100 citation\nexport const kept = 1;\n',
};

let template;
before(() => {
  template = makeGitTemplate({
    prefix: 'comment-citations-',
    files: BASE_FILES,
  });
});

/** A repo on branch `work` with `files` committed on top of `main`. */
function branchWith(files) {
  const root = copyGitRepo(template);
  runGit(root, 'checkout', '-q', '-b', 'work');
  writeFiles(root, files);
  runGit(root, 'add', '-A');
  runGit(root, 'commit', '-q', '--no-verify', '-m', 'work');
  return root;
}

const scan = (root, extra = {}) =>
  scanCommentCitations({ cwd: root, base: 'main', ...extra });

const pairs = (result) =>
  result.findings.map((f) => `${f.file}:${f.line} ${f.match}`);

describe('scanCommentCitations', () => {
  it('fails on each citation form, naming file:line', () => {
    const root = branchWith({
      'src/a.js': [
        'export const a = 1; // see Story #8844',
        '// guards both paths (Stories #7684, #8844)',
        '// keeps the lease (Story',
        '// #8845) until land',
        '// see SWARM-OS-8Y for the crash',
        'export const b = 2;',
      ].join('\n'),
      'tests/a.test.js': '// regression for PR #12\nexport {};\n',
    });
    const result = scan(root, { externalIds: ['SWARM-OS-[0-9A-Z]+'] });
    assert.equal(result.ok, true);
    assert.equal(result.passed, false);
    assert.deepEqual(pairs(result), [
      'src/a.js:1 Story #8844',
      'src/a.js:2 Stories #7684',
      'src/a.js:2 #8844',
      'src/a.js:3 Story #8845',
      'src/a.js:5 SWARM-OS-8Y',
      'tests/a.test.js:1 PR #12',
    ]);
  });

  it('passes a shortcut: trigger and citations inside literals', () => {
    const root = branchWith({
      'src/b.js': [
        '// shortcut: linear scan; trigger: #8844 when lists pass 1k',
        "const s = 'Story #8844';",
        'const t = `see #8844 ${s}`;',
        'const r = /#8844/;',
        'export { r, t };',
      ].join('\n'),
    });
    const result = scan(root);
    assert.equal(result.passed, true, pairs(result).join('\n'));
    assert.deepEqual(result.scanned, ['src/b.js']);
  });

  it('reads a pre-existing block only once the diff adds a line to it', () => {
    const untouched = branchWith({ 'src/new.js': 'export const n = 1;\n' });
    assert.equal(scan(untouched).passed, true);
    const extended = branchWith({
      'src/kept.js':
        '// carries an old Story #100 citation\n// and a new line\nexport const kept = 1;\n',
    });
    assert.deepEqual(pairs(scan(extended)), ['src/kept.js:1 Story #100']);
  });

  it('reads # comments in shell and YAML, skipping the shebang', () => {
    const root = branchWith({
      'bin/run.sh': '#!/bin/sh\n# retries per issue #321\necho ok # fine\n',
      'ci.yml': 'name: ci # tracked in Epic #9\n',
    });
    assert.deepEqual(pairs(scan(root)), [
      'bin/run.sh:2 issue #321',
      'ci.yml:1 Epic #9',
    ]);
  });

  it('scans the index in staged mode', () => {
    const root = copyGitRepo(template);
    writeFiles(root, { 'src/s.js': '// per Story #77\nexport {};\n' });
    runGit(root, 'add', 'src/s.js');
    assert.deepEqual(pairs(scan(root, { staged: true })), [
      'src/s.js:1 Story #77',
    ]);
  });

  it('a shortcut: trigger wrapped onto the next line stays exempt', () => {
    const root = branchWith({
      'src/w.js':
        '// shortcut: linear scan below 1k rows; trigger: when\n// #8844 lands and lists pass 1k\nexport {};\n',
    });
    assert.equal(scan(root).passed, true);
  });

  it('a shortcut: marker exempts only the citations after it in its paragraph', () => {
    const doc =
      '/**\n * shortcut: unbounded map, until #10\n *\n * Added for Story #1234.\n */\n';
    assert.deepEqual(findCitations(doc, 'js'), [
      { line: 4, match: 'Story #1234' },
    ]);
    assert.deepEqual(
      findCitations('// Story #12 fix; shortcut: none, n/a\n', 'js'),
      [{ line: 1, match: 'Story #12' }],
    );
  });

  it('reads # comments in CRLF files', () => {
    assert.deepEqual(
      findCitations('# see Story #123\r\nfoo: 1 # Epic #9\r\n', 'hash'),
      [
        { line: 1, match: 'Story #123' },
        { line: 2, match: 'Epic #9' },
      ],
    );
  });

  it('scans a changed path that contains a space', () => {
    const root = branchWith({
      'src/my file.js': '// see Story #12\nexport {};\n',
    });
    assert.deepEqual(pairs(scan(root)), ['src/my file.js:1 Story #12']);
  });

  it('reads the diff whatever the prefix and path-quoting config', () => {
    for (const [key, value] of [
      ['diff.noprefix', 'true'],
      ['diff.mnemonicPrefix', 'true'],
      ['core.quotePath', 'true'],
    ]) {
      const root = branchWith({ 'src/café.js': '// Story #5\nexport {};\n' });
      runGit(root, 'config', key, value);
      assert.deepEqual(pairs(scan(root)), ['src/café.js:1 Story #5'], key);
      writeFiles(root, { 'src/s.js': '// Story #6\n' });
      runGit(root, 'add', 'src/s.js');
      assert.deepEqual(
        pairs(scan(root, { staged: true })),
        ['src/s.js:1 Story #6'],
        key,
      );
    }
  });

  it('never reads an added `++ ` content line as a file header', () => {
    const root = branchWith({
      'a.txt': '++ counter\n++ b/src/kept.js\n',
      'src/y.js': '// see Story #5\nexport {};\n',
    });
    assert.deepEqual(pairs(scan(root)), ['src/y.js:1 Story #5']);
  });

  it('fails closed on a diff header it cannot read', () => {
    const fake = (_cwd, ...args) =>
      args.includes('diff')
        ? {
            status: 0,
            stdout: '+++ "b/odd\\tname.js"\n@@ -0,0 +1 @@\n',
            stderr: '',
          }
        : { status: 0, stdout: '', stderr: '' };
    const result = scan('/nowhere', { gitSpawnFn: fake });
    assert.equal(result.ok, false);
    assert.match(result.reason, /unreadable diff header/);
  });

  it('reports a failed diff instead of passing', () => {
    const root = copyGitRepo(template);
    const result = scan(root, { base: 'no-such-ref' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /git diff failed/);
  });
});

describe('the rule module', () => {
  it('states one scope: tests included, docs unscanned', () => {
    assert.equal(scanKind('tests/x.test.ts'), 'js');
    assert.equal(scanKind('README.md'), null);
    assert.match(commentRulesSentence(false), /cites a Story, PR or issue/);
    assert.match(commentRulesSentence(false), /shortcut:/);
    assert.doesNotMatch(commentRulesSentence(true), /cites/);
    assert.match(commentRulesSentence(true), /names a file this diff deletes/);
  });

  it('rejects an external id that does not compile', () => {
    assert.throws(() => citationPatterns(['(']));
  });

  it('ignores hex colours and counts', () => {
    assert.deepEqual(findCitations('// colour #fff, 3 retries', 'js'), []);
  });

  it('detects the install from delivery.handoff.firstChecks', () => {
    assert.deepEqual(commentCitationInstall({}), {
      installed: false,
      externalIds: [],
    });
    const config = {
      delivery: {
        handoff: {
          firstChecks: [
            {
              cmd: 'node',
              args: [
                '.agents/scripts/check-comment-citations.js',
                '--external-id',
                'APP-[0-9]+',
                '--external-id=OPS-[0-9]+',
              ],
            },
          ],
        },
      },
    };
    assert.deepEqual(commentCitationInstall(config), {
      installed: true,
      externalIds: ['APP-[0-9]+', 'OPS-[0-9]+'],
    });
  });
});

describe('checkCommentCitations CLI', () => {
  const run = (argv, deps) => {
    const out = [];
    const err = [];
    const code = checkCommentCitations(argv, {
      config: { project: { baseBranch: 'main' } },
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      ...deps,
    });
    return { code, out: out.join(''), err: err.join('') };
  };

  it('exits 1 naming file:line, 0 when clean', () => {
    const dirty = branchWith({ 'src/c.js': '// Story #5\nexport {};\n' });
    const r = run(['--base', 'main'], { cwd: dirty });
    assert.equal(r.code, 1);
    assert.match(r.err, /src\/c\.js:1 {2}Story #5/);
    const clean = branchWith({ 'src/d.js': 'export {};\n' });
    assert.equal(run(['--base', 'main'], { cwd: clean }).code, 0);
  });

  it('exits 2 on an uncompilable --external-id or an unknown flag', () => {
    const root = branchWith({ 'src/e.js': 'export {};\n' });
    assert.equal(run(['--external-id', '('], { cwd: root }).code, 2);
    assert.equal(run(['--nope'], { cwd: root }).code, 2);
  });

  it('takes staged-mode patterns from the installed firstChecks entry', () => {
    const root = copyGitRepo(template);
    writeFiles(root, { 'src/f.js': '// see APP-42\nexport {};\n' });
    runGit(root, 'add', 'src/f.js');
    const config = {
      delivery: {
        handoff: {
          firstChecks: [
            {
              cmd: 'node',
              args: [
                '.agents/scripts/check-comment-citations.js',
                '--external-id',
                'APP-[0-9]+',
              ],
            },
          ],
        },
      },
    };
    const r = run(['--staged'], { cwd: root, config });
    assert.equal(r.code, 1);
    assert.match(r.err, /APP-42/);
  });
});

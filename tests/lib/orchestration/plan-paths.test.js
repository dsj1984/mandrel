/**
 * The base branch's file list, and what persist says about the paths a plan
 * declares.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkPlanPaths,
  makeBaseTree,
  readBaseTree,
} from '../../../.agents/scripts/lib/orchestration/plan-paths.js';
import { assemblePlanStories } from '../../../.agents/scripts/lib/orchestration/plan-persist/story-ops.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const base = makeBaseTree({
  ref: 'main',
  files: ['src/a.js', 'src/deep/b.ts', 'app/[slug]/page.tsx', 'README.md'],
});

function story(slug, changes, extra = {}) {
  const { references, ...ticket } = extra;
  return {
    slug,
    type: 'story',
    title: slug,
    acceptance: ['done'],
    verify: ['npm test'],
    ...ticket,
    body: { goal: `Goal of ${slug}.`, changes, references },
  };
}

const check = (tickets, blockers) =>
  checkPlanPaths({
    stories: assemblePlanStories(tickets).stories,
    base,
    blockers,
  });

const removes = (target) => ({ path: target, assumption: 'deletes' });

describe('makeBaseTree', () => {
  it('has files, directories holding one, and globs matching one', () => {
    for (const present of [
      'src/a.js',
      './src/a.js',
      'src',
      'src/',
      'src/deep',
      'src/**',
      '**/*.ts',
      'src/*.{js,ts}',
      'app/[slug]/page.tsx',
      'app/[slug]/**',
      'app/[slug]/*.tsx',
    ]) {
      assert.equal(base.has(present), true, present);
    }
    for (const absent of [
      'src/b.js',
      'sr',
      'src/a',
      'src/*.ts',
      'app/[id]/**',
      'deep/b.ts',
    ]) {
      assert.equal(base.has(absent), false, absent);
    }
  });

  it('knows the end of a path at base, on whole segments', () => {
    assert.equal(base.endsAny('deep/b.ts'), true);
    assert.equal(base.endsAny('eep/b.ts'), false);
    assert.equal(base.endsAny('src/a.js'), false, 'not short for anything');
  });
});

describe('readBaseTree', () => {
  function repo() {
    const cwd = makeTempDir('plan-paths-');
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    const commit = (file) => {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), 'x\n');
      git('add', '.');
      git('commit', '-q', '-m', file);
    };
    const trackRemote = (ref) =>
      git('update-ref', 'refs/remotes/origin/main', ref);
    commit('src/one.js');
    return { cwd, git, commit, trackRemote };
  }
  const read = (cwd) => readBaseTree({ baseBranch: 'main', cwd });

  it('reads the local branch when there is no remote one, from any folder', () => {
    const { cwd, commit } = repo();
    commit('src/größe [x].js');
    const tree = read(path.join(cwd, 'src'));
    assert.equal(tree.ref, 'main');
    assert.equal(tree.has('src/one.js'), true);
    assert.equal(tree.has('src/größe [x].js'), true);
  });

  it('reads the remote branch when the local one is only behind it', () => {
    const { cwd, git, commit, trackRemote } = repo();
    commit('src/two.js');
    trackRemote('main');
    git('checkout', '-q', '-b', 'story-1');
    git('branch', '-q', '-f', 'main', 'main~1');
    const tree = read(cwd);
    assert.equal(tree.ref, 'origin/main');
    assert.equal(tree.has('src/two.js'), true);
  });

  it('reads the local branch when it carries its own commits', () => {
    const { cwd, commit, trackRemote } = repo();
    trackRemote('main');
    commit('src/two.js');
    const tree = read(cwd);
    assert.equal(tree.ref, 'main');
    assert.equal(tree.has('src/two.js'), true);
  });

  it('reads the remote branch when there is no local one', () => {
    const { cwd, git, trackRemote } = repo();
    trackRemote('main');
    git('checkout', '-q', '--detach');
    git('branch', '-q', '-D', 'main');
    assert.equal(read(cwd).ref, 'origin/main');
  });

  it('is null when neither can be read', () => {
    const { cwd } = repo();
    assert.equal(readBaseTree({ baseBranch: 'nope', cwd }), null);
    assert.equal(read(makeTempDir('plan-paths-no-repo-')), null);
  });
});

describe('a removal', () => {
  it('is refused when the path is absent at base', () => {
    const { errors, newPaths } = check([story('s', [removes('src/gone.js')])]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Story "s": changes\[\] deletes src\/gone\.js, /);
    assert.deepEqual(newPaths, []);
  });

  it('is accepted for a file, a directory or a glob that covers one at base', () => {
    const report = check([
      story('s', [
        removes('src/a.js'),
        removes('src/deep'),
        removes('**/*.md'),
      ]),
    ]);
    assert.deepEqual(report, { errors: [], warnings: [], newPaths: [] });
  });

  it('is accepted when a Story it waits for lists the path, at any distance', () => {
    const { errors } = check([
      story('first', ['lib/tmp.js', 'gen/**']),
      story('middle', ['src/a.js'], { depends_on: ['first'] }),
      story('last', [removes('lib/tmp.js'), removes('gen/x.json')], {
        depends_on: ['middle'],
      }),
    ]);
    assert.deepEqual(errors, []);
  });

  it('is refused when only an unrelated or a later Story lists the path', () => {
    const { errors } = check([
      story('other', ['lib/tmp.js']),
      story('s', [removes('lib/tmp.js')]),
      story('later', ['lib/tmp.js'], { depends_on: ['s'] }),
    ]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Story "s"/);
  });

  it('is accepted when an open blocker from an earlier plan lists the path', () => {
    const tickets = [
      story('first', ['src/a.js'], { depends_on: ['#12'] }),
      story('s', [removes('lib/tmp.js')], { depends_on: ['first'] }),
    ];
    const blocker = (body) => new Map([[12, { id: 12, body }]]);
    const listed = '## Goal\ng\n\n## Changes\n- `lib/tmp.js` — creates';
    assert.deepEqual(check(tickets, blocker(listed)).errors, []);
    for (const body of ['## Goal\ng', '## Changes\n- not a path', null]) {
      assert.equal(check(tickets, blocker(body)).errors.length, 1);
    }
  });
});

describe('a reference', () => {
  it('is a warning when absent at base, a shortened path included', () => {
    const { errors, warnings } = check([
      story('s', ['src/a.js'], { references: ['docs/x.md', 'deep/b.ts'] }),
    ]);
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 2);
    assert.match(
      warnings[0],
      /^Story "s": references\[\] names docs\/x\.md, which is absent at main/,
    );
  });

  it('is silent when present, or when a Story in the plan changes it', () => {
    const { warnings } = check([
      story('s', ['src/a.js'], {
        references: ['src/deep', 'src/**', 'docs/x.md', 'docs'],
      }),
      story('t', ['docs/x.md']),
    ]);
    assert.deepEqual(warnings, []);
  });
});

describe('the declared paths new at base', () => {
  it('are listed once each, and are never a warning', () => {
    const { warnings, newPaths } = check([
      story('s', ['src/a.js', 'src/new.js', 'lib/typo.js']),
      story('t', ['src/new.js', 'gen/**', removes('README.md')], {
        depends_on: ['s'],
      }),
    ]);
    assert.deepEqual(warnings, []);
    assert.deepEqual(newPaths, ['src/new.js', 'lib/typo.js', 'gen/**']);
  });
});

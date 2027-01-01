/**
 * normalize-pr-title.test.js — the assembled PR title and body.
 *
 * `conventional-subject.test.js` pins the rules in isolation; this file drives
 * the module's one public seam, `buildPullRequestFields`, with an injected
 * `git log` so the branch read is exercised for real: the NUL record split,
 * the oldest-first ordering the type tie-break depends on, and the degraded
 * path when git cannot answer.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { COVERAGE_DEFERRED_REASONS } from '../../../../coverage-deferral.js';
import { makeTempDir } from '../../../../test-temp.js';
import { buildPullRequestFields } from '../normalize-pr-title.js';
import { liftTrailers } from '../pr-body-trailers.js';

const NUL = String.fromCharCode(0);

/**
 * A `gitSpawn` stand-in replaying `messages` for the full read,
 * `ownMessages` for the `--first-parent` own-commit read, and nothing for the
 * `--name-only` baseline-refresh read.
 */
function gitLog(messages, ownMessages = messages) {
  const calls = [];
  const fn = (cwd, ...args) => {
    calls.push({ cwd, args });
    if (args.includes('--name-only')) return { status: 0, stdout: '' };
    const replay = args.includes('--first-parent') ? ownMessages : messages;
    return { status: 0, stdout: replay.map((m) => `${m}${NUL}\n`).join('') };
  };
  fn.calls = calls;
  return fn;
}

function build({
  storyTitle,
  storyId = 4321,
  storyBody = '',
  messages = [],
  ownMessages = messages,
  trailerKeys,
  coverageDeferred,
}) {
  return buildPullRequestFields({
    coverageDeferred,
    storyTitle,
    storyId,
    storyBody,
    storyBranch: `story-${storyId}`,
    baseBranch: 'main',
    cwd: '/repo',
    gitSpawn: gitLog(messages, ownMessages),
    config: trailerKeys && {
      delivery: { pullRequest: { bodyTrailers: trailerKeys } },
    },
  });
}

test('an already-conventional Story title is preserved verbatim', () => {
  const { title } = build({
    storyTitle:
      'feat(gates): make the dead-exports ratchet detect whole-file death',
    storyId: 5001,
    messages: ['docs: unrelated'],
  });
  assert.equal(
    title,
    'feat(gates): make the dead-exports ratchet detect whole-file death (#5001)',
  );
});

test('a prose title is synthesized with the branch dominant type', () => {
  const { title } = build({
    storyTitle: 'Check/CI gate sweep: retire vacuous and orphaned gates',
    storyId: 5004,
    messages: [
      'chore(gates): retire vacuous gates (refs #5004)\n\nbody',
      'docs(ci): rewrite entry 2 (refs #5004)',
      'chore(baselines): prune orphan rows (refs #5004)',
    ],
  });
  assert.equal(
    title,
    'chore: check/CI gate sweep: retire vacuous and orphaned gates (#5004)',
  );
});

test('an acronym-led title keeps its casing', () => {
  const { title } = build({
    storyTitle: 'CRAP surface diet: delete the dead combined scan',
    storyId: 5002,
    messages: ['refactor(crap): delete the dead combined scan'],
  });
  assert.equal(
    title,
    'refactor: CRAP surface diet: delete the dead combined scan (#5002)',
  );
});

test('no commits → the safe default type', () => {
  const { title, breaking } = build({
    storyTitle: 'Rename the published npm package',
    storyId: 42,
  });
  assert.equal(title, 'chore: rename the published npm package (#42)');
  assert.equal(breaking, false);
});

test('an empty title falls back to the Story reference', () => {
  assert.equal(
    build({ storyTitle: '   ', storyId: 42 }).title,
    'chore: story #42 (#42)',
  );
  assert.equal(
    build({ storyTitle: undefined, storyId: 42 }).title,
    'chore: story #42 (#42)',
  );
});

test('a declared break marks both title shapes', () => {
  const synthesized = build({
    storyTitle: 'Retire the lint-baseline shell',
    storyId: 5004,
    messages: [
      'chore(gates): retire the shell\n\nBREAKING CHANGE: delete `project.commands.lintBaseline`.',
    ],
  });
  assert.equal(
    synthesized.title,
    'chore!: retire the lint-baseline shell (#5004)',
  );
  assert.equal(synthesized.breaking, true);
  assert.deepEqual(synthesized.breakingNotes, [
    'delete `project.commands.lintBaseline`.',
  ]);

  const preserved = build({
    storyTitle: 'refactor(config): retire the lint-baseline shell',
    storyId: 5004,
    storyBody: 'BREAKING CHANGE: delete `project.commands.lintBaseline`.',
  });
  assert.equal(
    preserved.title,
    'refactor(config)!: retire the lint-baseline shell (#5004)',
  );
});

test('a title that already carries `!` is not double-marked', () => {
  const { title } = build({
    storyTitle: 'feat(api)!: drop the v1 endpoint',
    storyId: 7,
    messages: ['feat(api)!: drop the v1 endpoint'],
  });
  assert.equal(title, 'feat(api)!: drop the v1 endpoint (#7)');
});

test('the body carries the Closes footer, and nothing else when clean', () => {
  const { body } = build({ storyTitle: 'Tidy up', storyId: 5004 });
  assert.equal(body, 'Closes #5004\n\n_Auto-opened by `/mandrel-deliver`._');
});

test('the BREAKING CHANGE footer goes last', () => {
  const { body } = build({
    storyTitle: 'Tidy up',
    storyId: 5004,
    storyBody: 'BREAKING CHANGE: delete `project.commands.lintBaseline`.',
  });
  assert.match(body, /^Closes #5004\n/);
  assert.equal(
    body.split('\n').at(-1),
    'BREAKING CHANGE: delete `project.commands.lintBaseline`.',
  );
});

test('a declared trailer is lifted after the marker', () => {
  const { body } = build({
    storyTitle: 'Tidy up',
    storyId: 5004,
    trailerKeys: ['Policy-impact'],
    messages: [
      'fix(cart): tidy (refs #5004)\n\nPolicy-impact: none — cart-only edit',
    ],
  });
  assert.equal(
    body,
    'Closes #5004\n\n_Auto-opened by `/mandrel-deliver`._\n\nPolicy-impact: none — cart-only edit',
  );
});

test('the BREAKING CHANGE footer still goes after a lifted trailer', () => {
  const { body } = build({
    storyTitle: 'Tidy up',
    storyId: 5004,
    trailerKeys: ['Policy-impact'],
    storyBody: 'BREAKING CHANGE: drop v1.',
    messages: ['fix: tidy\n\nPolicy-impact: none — cart-only edit'],
  });
  const lines = body.split('\n');
  assert.equal(lines.at(-1), 'BREAKING CHANGE: drop v1.');
  assert.equal(lines.at(-3), 'Policy-impact: none — cart-only edit');
});

test('a coverage deferral puts its prose line, then its key line, beneath Closes', () => {
  for (const reason of Object.values(COVERAGE_DEFERRED_REASONS)) {
    const { body } = build({
      storyTitle: 'Defer',
      storyId: 5955,
      coverageDeferred: reason,
    });
    const lines = body.split('\n');
    assert.equal(lines[0], 'Closes #5955');
    assert.match(lines[2], /^Coverage deferred to CI: /);
    assert.equal(lines[3], `Coverage-deferred: ${reason}`);
  }
  assert.doesNotMatch(
    build({ storyTitle: 'Plain', coverageDeferred: null }).body,
    /Coverage-deferred/,
  );
});

test('the last commit carrying a declared trailer wins, matched case-insensitively', () => {
  const { body } = build({
    storyTitle: 'Tidy up',
    trailerKeys: ['Policy-impact'],
    messages: [
      'fix: first\n\nPolicy-impact: high — older',
      'fix: second\n\npolicy-impact:   none — newer  ',
      'docs: third, no trailer',
      'docs: prose only\n\nThis paragraph mentions Policy-impact: nothing\nbut is prose.\n\nMore prose.',
    ],
  });
  assert.equal(body.split('\n').at(-1), 'Policy-impact: none — newer');
});

test('a declared key no commit carries appends nothing and logs one info line', () => {
  const infos = [];
  const lines = liftTrailers({
    commitMessages: [
      'fix: tidy',
      'Policy-impact: a subject line is not a trailer',
    ],
    config: { delivery: { pullRequest: { bodyTrailers: ['Policy-impact'] } } },
    logger: { info: (msg) => infos.push(msg) },
  });
  assert.deepEqual(lines, []);
  assert.equal(infos.length, 1);
  assert.match(infos[0], /\[normalize-pr-title\].*"Policy-impact"/);
  const { body } = build({
    storyTitle: 'Tidy up',
    storyId: 5004,
    trailerKeys: ['Policy-impact'],
    messages: ['fix: tidy'],
  });
  assert.equal(body, 'Closes #5004\n\n_Auto-opened by `/mandrel-deliver`._');
});

/** Lift `Release-note` from `messages`, recording what was logged. */
function lift(...messages) {
  const warnings = [];
  const infos = [];
  const lines = liftTrailers({
    commitMessages: messages,
    config: { delivery: { pullRequest: { bodyTrailers: ['Release-note'] } } },
    logger: {
      warn: (msg) => warnings.push(msg),
      info: (msg) => infos.push(msg),
    },
  });
  return { lines, warnings, infos };
}

const ATTRIBUTION = 'Co-Authored-By: A <a@example.com>\nClaude-Session: abc';

for (const [name, tail] of [
  ['attribution trailers', ATTRIBUTION],
  ['a breaking-change footer', 'BREAKING CHANGE: the flag is gone'],
  ['a wrapped breaking-change footer', 'BREAKING CHANGE: the flag\nis gone'],
  ['both', `BREAKING-CHANGE: gone\n\n${ATTRIBUTION}`],
]) {
  test(`a declared trailer in its own paragraph above ${name} is copied`, () => {
    const result = lift(
      `fix: x\n\nWhy.\n\nRelease-note: staff — New.\n\n${tail}`,
    );
    assert.deepEqual(result, {
      lines: ['', 'Release-note: staff — New.'],
      warnings: [],
      infos: [],
    });
  });
}

test('a folded trailer value is copied as one whole line', () => {
  const { lines, warnings } = lift(
    `fix: x\n\nRelease-note: staff — The Glossary\n  explains every\n\tterm.\nRefs: 1\n\n${ATTRIBUTION}`,
    'docs: later commit without the trailer',
  );
  assert.deepEqual(lines, [
    '',
    'Release-note: staff — The Glossary explains every term.',
  ]);
  assert.deepEqual(warnings, []);
});

for (const [name, body] of [
  ['wrapped without indentation', 'Release-note: staff — The\nGlossary.'],
  ['sharing its paragraph with prose', 'Some prose.\nRelease-note: staff'],
  [
    'in prose above the trailers',
    `Release-note: text\nis prose.\n\n${ATTRIBUTION}`,
  ],
  ['above a prose paragraph', 'Release-note: staff\n\nMore prose.'],
  ['empty', 'Release-note:'],
]) {
  test(`a declared key ${name} is not copied, and the warning names the commit`, () => {
    const { lines, warnings, infos } = lift(`fix: the culprit\n\n${body}`);
    assert.deepEqual(lines, []);
    assert.deepEqual(infos, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /"Release-note".*"fix: the culprit"/);
  });
}

test('an older liftable value is copied while the newer uncopied one is warned about', () => {
  const { lines, warnings } = lift(
    'fix: good\n\nRelease-note: older',
    'fix: bad\n\nRelease-note: newer\nbut cut.',
  );
  assert.deepEqual(lines, ['', 'Release-note: older']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /"fix: bad"/);
  assert.doesNotMatch(warnings[0], /"fix: good"/);
});

test('an uncopied value superseded by a later liftable one is not warned about', () => {
  const { lines, warnings } = lift(
    'fix: bad\n\nRelease-note: first\nbut cut.',
    'fix: good\n\nRelease-note: second',
  );
  assert.deepEqual(lines, ['', 'Release-note: second']);
  assert.deepEqual(warnings, []);
});

test('no declared keys leaves the body byte-identical even when trailers exist', () => {
  const { body } = build({
    storyTitle: 'Tidy up',
    storyId: 5004,
    messages: ['fix: tidy\n\nPolicy-impact: none'],
  });
  assert.equal(body, 'Closes #5004\n\n_Auto-opened by `/mandrel-deliver`._');
});

test('the branch read is oldest-first over the base..head range', () => {
  const gitSpawn = gitLog(['docs: older', 'chore: newer']);
  const { title } = buildPullRequestFields({
    storyTitle: 'A sweep',
    storyId: 1,
    storyBranch: 'story-1',
    baseBranch: 'main',
    cwd: '/repo',
    gitSpawn,
  });
  assert.deepEqual(
    gitSpawn.calls.map((c) => c.args),
    [
      ['log', '--reverse', '--format=%B%x00', 'main..story-1'],
      [
        'log',
        '--first-parent',
        '--no-merges',
        '--reverse',
        '--format=%B%x00',
        'main..story-1',
      ],
      [
        'log',
        '--format=%x00%s',
        '--name-only',
        'main..story-1',
        '--',
        'baselines/coverage.json',
        'baselines/crap.json',
        'baselines/mutation.json',
        'baselines/bundle-size.json',
      ],
      ['log', '--first-parent', '--format=%b', 'main..story-1'],
    ],
  );
  // Same hidden rank and same count → the oldest commit's type wins.
  assert.equal(title, 'docs: a sweep (#1)');
});

test('a failed or throwing read degrades to the default type', () => {
  const failing = () => ({ status: 128, stdout: '' });
  const throwing = () => {
    throw new Error('boom');
  };
  for (const gitSpawn of [failing, throwing]) {
    const { title, breaking } = buildPullRequestFields({
      storyTitle: 'A sweep',
      storyId: 1,
      storyBranch: 'story-1',
      baseBranch: 'main',
      cwd: '/repo',
      gitSpawn,
    });
    assert.equal(title, 'chore: a sweep (#1)');
    assert.equal(breaking, false);
  }
});

test('merged-in commits cannot set the type; only the own-commit read does', () => {
  const { title } = build({
    storyTitle: 'Restyle the hero',
    messages: ['style: own tweak', 'revert: their undo', 'merge their branch'],
    ownMessages: ['style: own tweak'],
  });
  assert.equal(title, 'style: restyle the hero (#4321)');
});

test('a trailer on a merge commit is overridden by a later regular commit', () => {
  const { body } = build({
    storyTitle: 'Tidy up',
    messages: [
      'chore: merge lab-a\n\nDesign-lab-branch: lab-a',
      'fix: follow-up\n\nDesign-lab-branch: lab-b',
    ],
    ownMessages: ['fix: follow-up\n\nDesign-lab-branch: lab-b'],
    trailerKeys: ['Design-lab-branch'],
  });
  assert.match(body, /\nDesign-lab-branch: lab-b$/);
});

/** Run git in `cwd` with a fixed identity so commits need no host config. */
function git(cwd, ...args) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
}

test('a real --no-ff merge carries its trailer into the body and leaves the type alone', () => {
  const repo = makeTempDir('pr-merge-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: root');
  git(repo, 'checkout', '-q', '-b', 'lab');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'revert: undo my tweak');
  git(repo, 'checkout', '-q', '-b', 'story-7', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'style: own tweak');
  git(
    repo,
    'merge',
    '-q',
    '--no-ff',
    'lab',
    '-m',
    'chore: merge lab',
    '-m',
    'Design-lab-branch: lab',
  );

  const { title, body } = buildPullRequestFields({
    storyTitle: 'Restyle the hero',
    storyId: 7,
    storyBranch: 'story-7',
    baseBranch: 'main',
    cwd: repo,
    config: {
      delivery: { pullRequest: { bodyTrailers: ['Design-lab-branch'] } },
    },
  });
  assert.equal(title, 'style: restyle the hero (#7)');
  assert.match(body, /\nDesign-lab-branch: lab$/);
});

/** A repo whose `story-<id>` branch rewrites baseline files as `commits` say. */
function refreshRepo(storyId, commits) {
  const repo = makeTempDir('pr-refresh-');
  git(repo, 'init', '-q', '-b', 'main');
  mkdirSync(path.join(repo, 'baselines'));
  mkdirSync(path.join(repo, 'gates'));
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: root');
  git(repo, 'checkout', '-q', '-b', `story-${storyId}`);
  for (const { subject, files } of commits) {
    for (const file of files) {
      writeFileSync(path.join(repo, file), `${subject}\n`);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', subject);
  }
  return repo;
}

function buildIn(repo, storyId, extra = {}) {
  return buildPullRequestFields({
    storyTitle: 'feat: ship it',
    storyId,
    storyBranch: `story-${storyId}`,
    baseBranch: 'main',
    cwd: repo,
    ...extra,
  });
}

test('a tagged commit adds a Baseline-refresh line naming only the kinds it changed', () => {
  const repo = refreshRepo(8, [
    {
      subject: 'chore(baselines): baseline-refresh: re-anchor',
      files: ['baselines/crap.json', 'baselines/coverage.json'],
    },
    { subject: 'fix: lower mi', files: ['baselines/maintainability.json'] },
    {
      subject: 'feat!: drop the flag',
      files: ['src.js'],
    },
  ]);
  const { title, body } = buildIn(repo, 8, {
    storyBody: 'BREAKING CHANGE: the flag is gone',
  });
  assert.equal(title, 'feat!: ship it (#8)');
  assert.match(
    body,
    /^Closes #8\n\nBaseline-refresh: coverage, crap\n\n_Auto-opened/,
  );
  assert.ok(
    body.indexOf('Baseline-refresh:') < body.indexOf('BREAKING CHANGE:'),
    'the key line precedes the breaking footer',
  );
});

test('a body line on one of the branch commits carries duplication, which has no baseline file', () => {
  const repo = refreshRepo(11, [
    {
      subject: 'chore: baseline-refresh: crap',
      files: ['baselines/crap.json'],
    },
    { subject: 'feat: copy it', files: ['src.js'] },
  ]);
  const line = (...args) => git(repo, 'commit', '-q', '--allow-empty', ...args);
  assert.match(buildIn(repo, 11).body, /^Baseline-refresh: crap$/m);

  // A line that came in with a merged commit was accepted elsewhere.
  git(repo, 'checkout', '-q', '-b', 'other', 'main');
  line('-m', 'feat: other', '-m', 'Baseline-refresh: duplication');
  git(repo, 'checkout', '-q', 'story-11');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'chore: merge other', 'other');
  // Coverage has a file, so naming it in a body refreshes nothing.
  line('-m', 'feat: next', '-m', 'Baseline-refresh: coverage');
  assert.match(buildIn(repo, 11).body, /^Baseline-refresh: crap$/m);

  line('-m', 'feat: copy more', '-m', 'Why.\n\nBaseline-refresh: duplication');
  assert.match(
    buildIn(repo, 11).body,
    /^Baseline-refresh: crap, duplication$/m,
  );
});

test("a gate's configured baselinePath decides which kind a file belongs to", () => {
  const repo = refreshRepo(9, [
    {
      subject: 'chore(baselines): baseline-refresh: move coverage',
      files: ['gates/cov.json'],
    },
  ]);
  const { body } = buildIn(repo, 9, {
    config: {
      delivery: {
        quality: { gates: { coverage: { baselinePath: 'gates/cov.json' } } },
      },
    },
  });
  assert.match(body, /\nBaseline-refresh: coverage\n/);
});

test('with no tagged commit the title and body are unchanged', () => {
  const repo = refreshRepo(10, [
    { subject: 'feat: lower coverage', files: ['baselines/coverage.json'] },
  ]);
  const { title, body } = buildIn(repo, 10);
  assert.equal(title, 'feat: ship it (#10)');
  assert.equal(body, 'Closes #10\n\n_Auto-opened by `/mandrel-deliver`._');
});

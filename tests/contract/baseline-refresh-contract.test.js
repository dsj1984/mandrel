// The gates-and-baselines skill must teach the refresh-commit subject that
// check-baselines' refresh-ack phase actually matches, and the acknowledgment
// must survive a squash merge whose body close built.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCheckBaselines } from '../../.agents/scripts/check-baselines.js';
import { __resetForTests } from '../../.agents/scripts/lib/baselines/git-base.js';
import { currentKernelVersion } from '../../.agents/scripts/lib/baselines/kernel.js';
import { buildPullRequestFields } from '../../.agents/scripts/lib/orchestration/single-story-close/phases/normalize-pr-title.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const read = (rel) => readFileSync(path.join(repoRoot, rel), 'utf8');

const SKILL_DIR = '.agents/skills/core/gates-and-baselines';

// Read from source, so the pin also proves refresh-ack matches subjects on it.
function refreshTag() {
  const source = read('.agents/scripts/lib/baselines/refresh-line.js');
  const matches = [...source.matchAll(/const REFRESH_TAG = '([^']+)';/g)];
  assert.equal(matches.length, 1, 'refresh-line.js declares REFRESH_TAG once');
  assert.match(
    read(
      '.agents/scripts/lib/orchestration/check-baselines/phases/refresh-ack.js',
    ),
    /commit\.subject\.includes\(REFRESH_TAG\)/,
  );
  return matches[0][1];
}

function subjectExamples(markdown) {
  return [...markdown.matchAll(/`(chore\(baselines\): [^`]+)`/g)].map(
    (m) => m[1],
  );
}

test('the skill capsule pins a refresh subject carrying the gate tag', () => {
  const tag = refreshTag();
  const examples = subjectExamples(read(`${SKILL_DIR}/SKILL.md`));
  assert.ok(examples.length > 0, 'SKILL.md shows a refresh subject example');
  for (const subject of examples) {
    assert.ok(
      subject.includes(tag),
      `subject example ${JSON.stringify(subject)} lacks ${JSON.stringify(tag)}`,
    );
  }
});

test('the reference procedure commits a subject carrying the gate tag', () => {
  const tag = refreshTag();
  const reference = read(`${SKILL_DIR}/reference.md`);
  const subject = reference
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('chore(baselines):'));
  assert.ok(subject, 'reference.md procedure shows the commit subject');
  assert.ok(subject.includes(tag));
});

test('neither skill file prescribes a body trailer the gate never reads', () => {
  for (const file of ['SKILL.md', 'reference.md']) {
    assert.doesNotMatch(
      read(`${SKILL_DIR}/${file}`),
      /baseline-refresh: true/,
      `${file} still prescribes the unread body trailer`,
    );
  }
});

function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd, encoding: 'utf8' },
  );
}

function writeCoverage(repo, value) {
  writeFileSync(
    path.join(repo, 'baselines', 'coverage.json'),
    JSON.stringify({
      $schema: 'coverage.schema.json',
      kernelVersion: currentKernelVersion('coverage'),
      rows: [
        { path: 'src/a.js', lines: value, branches: value, functions: value },
      ],
    }),
  );
}

/** main holds coverage 95; story-1's tagged commit lowers it to 70. */
function squashFixture() {
  const repo = makeTempDir('baseline-refresh-squash-');
  mkdirSync(path.join(repo, 'baselines'));
  writeFileSync(
    path.join(repo, '.agentrc.json'),
    JSON.stringify({
      project: {
        baseBranch: 'main',
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
        docsContextFiles: [],
        commands: { test: 'echo', typecheck: 'echo' },
      },
      github: { owner: 'x', repo: 'y', operatorHandle: '@ci' },
      delivery: {
        quality: {
          gates: {
            coverage: {
              enabled: true,
              baselinePath: 'baselines/coverage.json',
              tolerance: { kind: 'absolute', value: 0.5 },
              floors: { '*': { lines: 50 } },
            },
          },
        },
      },
    }),
  );
  writeCoverage(repo, 95);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'chore: root');
  git(repo, 'checkout', '-q', '-b', 'story-1');
  writeCoverage(repo, 70);
  git(repo, 'commit', '-qam', 'chore(baselines): baseline-refresh: re-anchor');
  return repo;
}

/** Squash story-1 onto a fresh queue branch off main, as a merge queue does. */
function squashOnto(repo, branch, body) {
  git(repo, 'checkout', '-q', '-b', branch, 'main');
  git(repo, 'merge', '-q', '--squash', 'story-1');
  git(repo, 'commit', '-q', '-m', 'feat: ship it (#1)', '-m', body);
}

async function gateExit(repo, kind = 'coverage') {
  __resetForTests();
  const res = await runCheckBaselines({
    argv: ['--no-friction', '--gate', kind],
    cwd: repo,
    env: {},
  });
  return res.exitCode;
}

test('a refresh acknowledged on the branch survives a squash whose body close built', async () => {
  const repo = squashFixture();
  assert.equal(await gateExit(repo), 0, 'the tagged branch passes');

  const { body } = buildPullRequestFields({
    storyTitle: 'feat: ship it',
    storyId: 1,
    storyBranch: 'story-1',
    baseBranch: 'main',
    cwd: repo,
  });
  assert.match(body, /^Baseline-refresh: coverage$/m);

  squashOnto(repo, 'queue-with-line', body);
  assert.equal(await gateExit(repo), 0, 'the squash with the line passes');

  git(repo, 'checkout', '-q', 'story-1');
  squashOnto(
    repo,
    'queue-without-line',
    body.replace(/^Baseline-refresh: .*$/m, ''),
  );
  assert.equal(await gateExit(repo), 4, 'the squash without the line fails');
});

/** main holds one file; story-1 copies it, naming duplication in the body. */
function copyFixture() {
  const repo = makeTempDir('duplication-refresh-squash-');
  const source = Array.from(
    { length: 12 },
    (_, i) => `export const f${i} = (a, b) => (a > ${i} ? a * b : b - ${i});\n`,
  ).join('');
  writeFileSync(
    path.join(repo, '.agentrc.json'),
    JSON.stringify({
      project: {
        baseBranch: 'main',
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      delivery: {
        quality: {
          gates: { duplication: { floors: { '*': { percentage: 100 } } } },
        },
      },
    }),
  );
  mkdirSync(path.join(repo, 'src'));
  writeFileSync(path.join(repo, 'src', 'a.js'), source);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'chore: root');
  git(repo, 'checkout', '-q', '-b', 'story-1');
  writeFileSync(path.join(repo, 'src', 'b.js'), source);
  git(repo, 'add', '-A');
  git(
    repo,
    'commit',
    '-q',
    '-m',
    'feat: copy it',
    '-m',
    'Baseline-refresh: duplication',
  );
  return repo;
}

test('a rise accepted by a commit body line survives a squash whose body close built', async () => {
  const repo = copyFixture();
  assert.equal(await gateExit(repo, 'duplication'), 0);

  const { body } = buildPullRequestFields({
    storyTitle: 'feat: ship it',
    storyId: 1,
    storyBranch: 'story-1',
    baseBranch: 'main',
    cwd: repo,
  });
  assert.match(body, /^Baseline-refresh: duplication$/m);

  squashOnto(repo, 'queue-with-line', body);
  assert.equal(await gateExit(repo, 'duplication'), 0);

  git(repo, 'checkout', '-q', 'story-1');
  squashOnto(repo, 'queue-without-line', 'Closes #1');
  assert.equal(await gateExit(repo, 'duplication'), 4);
});

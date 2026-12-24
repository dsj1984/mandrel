/**
 * A branch that only deletes well-scoring functions, run through the gates
 * the handoff, close and CI apply to it, in a real repository. Nothing scores
 * its maintainability. The gates that stay may update their own rows; in this
 * fully covered file without clones, that is only the pruned CRAP rows.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pruneStaleCrapRows } from '../.agents/scripts/lib/baselines/crap-prune.js';
import { currentKernelVersion } from '../.agents/scripts/lib/baselines/kernel.js';
import { encodeCrapFiles } from '../.agents/scripts/lib/baselines/kinds/_crap-codec.js';
import { envelopeExtras } from '../.agents/scripts/lib/baselines/kinds/crap.js';
import { resolveConfig } from '../.agents/scripts/lib/config-resolver.js';
import { runDuplicationCloseRescore } from '../.agents/scripts/lib/orchestration/story-close/duplication-close-rescore.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import { runGit, seedGitIdentity } from './fixtures/git-fixture.js';

const SCRIPTS = fileURLToPath(new URL('../.agents/scripts/', import.meta.url));
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
);
const QUIET = { info: () => {}, warn: () => {}, error: () => {} };
const REL = 'src/mod.js';

const fn = (name, op) => `export function ${name}(a, b) { return a ${op} b; }`;
/** Branchier than the ones around it, so deleting those lowers any average. */
const BUSY = `export function pick(a, b) {
  if (a > b) return a;
  if (b > 10) return b;
  return a === b ? 0 : 1;
}`;

let root;
let base;

function writeJson(rel, value) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), `${JSON.stringify(value, null, 2)}\n`);
}

function envelope(kind, body) {
  return {
    $schema: `.agents/schemas/baselines/${kind}.schema.json`,
    kernelVersion: currentKernelVersion(kind),
    ...body,
  };
}

/** Full coverage of the functions at `spans` (`[name, first, last]` lines). */
function writeCoverage(spans) {
  const file = path.join(root, REL);
  const entry = { path: file, branchMap: {}, b: {} };
  const maps = { fnMap: {}, f: {}, statementMap: {}, s: {} };
  spans.forEach(([name, first, last], i) => {
    const loc = {
      start: { line: first, column: 0 },
      end: { line: last, column: 80 },
    };
    maps.fnMap[i] = { name, decl: loc, loc, line: first };
    maps.f[i] = 1;
    maps.statementMap[i] = loc;
    maps.s[i] = 1;
  });
  writeJson('ci/coverage-final.json', { [file]: { ...entry, ...maps } });
}

function runScript(script, args, env = {}) {
  const run = spawnSync(
    process.execPath,
    [path.join(SCRIPTS, script), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...CLEAN_ENV, ...env },
    },
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe('a change that only deletes well-scoring functions', () => {
  before(() => {
    root = fs.realpathSync(makeTempDir('deletion-only-'));
    runGit(root, 'init', '-q', '-b', 'main');
    seedGitIdentity(root);
    fs.writeFileSync(path.join(root, '.gitignore'), 'ci/\n');
    writeJson('.agentrc.json', {
      project: {
        baseBranch: 'main',
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
      delivery: {
        quality: {
          gates: {
            coverage: {},
            crap: { targetDirs: ['src'] },
            duplication: { targetDirs: ['src'] },
          },
        },
      },
    });
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(
      path.join(root, REL),
      `${fn('add', '+')}\n${fn('sub', '-')}\n${BUSY}\n`,
    );
    const row = (method, crap) => ({ path: REL, method, crap });
    writeJson(
      'baselines/crap.json',
      envelope('crap', {
        ...envelopeExtras({ cwd: root }),
        files: encodeCrapFiles([row('add', 1), row('pick', 4), row('sub', 1)]),
      }),
    );
    writeJson(
      'baselines/coverage.json',
      envelope('coverage', {
        rows: [{ path: REL, lines: 100, branches: 100, functions: 100 }],
      }),
    );
    writeJson(
      'baselines/duplication.json',
      envelope('duplication', { rows: [] }),
    );
    writeJson('baselines/cyclomatic.json', { ceiling: 12, rows: [] });
    runGit(root, 'add', '-A');
    runGit(root, 'commit', '-q', '-m', 'seed');
    base = runGit(root, 'rev-parse', 'HEAD');

    runGit(root, 'checkout', '-q', '-b', 'story-1');
    fs.writeFileSync(path.join(root, REL), `${BUSY}\n`);
    runGit(root, 'commit', '-q', '-am', 'drop two unused functions');
    writeCoverage([['pick', 1, 5]]);
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('needs only its CRAP rows pruned, and the duplication re-score commits nothing', async () => {
    const { pruned } = await pruneStaleCrapRows({
      writePath: path.join(root, 'baselines/crap.json'),
      baseRef: base,
      cwd: root,
    });
    assert.equal(pruned, 2);
    runGit(root, 'commit', '-q', '-am', 'prune');
    const rescore = await runDuplicationCloseRescore({
      cwd: root,
      storyId: 1,
      baseBranch: 'main',
      storyBranch: 'story-1',
      config: resolveConfig({ cwd: root }),
      logger: QUIET,
    });
    assert.equal(rescore.committed, false, JSON.stringify(rescore));
    assert.equal(rescore.reason, 'unchanged', JSON.stringify(rescore));
    assert.equal(runGit(root, 'status', '--porcelain'), '');
    assert.deepEqual(
      runGit(root, 'diff', '--name-only', base, 'HEAD').split('\n'),
      ['baselines/crap.json', REL],
    );
  });

  it('passes the preview against measured coverage', () => {
    const { status, output } = runScript('quality-preview.js', [
      '--changed-since',
      base,
      '--coverage-artifact',
      'ci/coverage-final.json',
      '--json',
    ]);
    assert.equal(status, 0, output);
    assert.doesNotMatch(output, /maintainab/i);
    const { crap } = JSON.parse(output);
    assert.equal(crap.envelope.summary.total, 1, 'the kept method was scored');
  });

  it('passes the cyclomatic ratchet and the baseline check close and CI run', () => {
    const cyclomatic = runScript('check-cyclomatic.js', []);
    assert.equal(cyclomatic.status, 0, cyclomatic.output);
    assert.doesNotMatch(cyclomatic.output, /maintainab/i);
    const check = runScript(
      'check-baselines.js',
      ['--format', 'text', '--no-friction'],
      { BASELINE_REF: base },
    );
    assert.equal(check.status, 0, check.output);
    assert.doesNotMatch(check.output, /maintainab/i);
    for (const kind of ['coverage', 'crap', 'duplication']) {
      assert.match(check.output, new RegExp(`- ${kind}: PASS`));
    }
  });
});

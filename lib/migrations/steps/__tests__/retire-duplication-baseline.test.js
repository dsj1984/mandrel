/**
 * The duplication-baseline step, run the way an upgrade runs it: over a real
 * project directory, before the retired-key list strips the path it reads.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { getAgentrcValidator } from '../../../../.agents/scripts/lib/config-schema.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { runMigrations } from '../../index.js';
import { retireDuplicationBaseline } from '../retire-duplication-baseline.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const DEFAULT_BASELINE = 'baselines/duplication.json';

/** A config that is valid but for what `duplication` holds. */
const configWith = (duplication) => ({
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
  delivery: { quality: { gates: { duplication } } },
});

/** @param {Record<string, object>} files repo-relative path → JSON content */
function project(files) {
  const root = makeTempDir('retire-dup-baseline-');
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(content));
  }
  return root;
}

/** One upgrade; the lines it printed. */
function upgrade(root) {
  const lines = [];
  const log = (line) => lines.push(line);
  runMigrations({
    fromVersion: '2.97.0',
    ctx: { projectRoot: root, log },
    log,
  });
  return lines;
}

const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const readJson = (root, rel) =>
  JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

/** Every file under `root` with its bytes. */
function snapshot(root) {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((file) => [file, fs.readFileSync(file, 'utf8')]);
}

describe('the duplication-baseline upgrade step', () => {
  it('deletes the baseline, strips both keys, names the scripts and has nothing left for a second run', () => {
    const removed = {
      'dup:update': 'node .agents/scripts/update-duplication-baseline.js',
      'dup:anchor':
        'node .agents/scripts/update-duplication-baseline.js --full-scope',
    };
    const pkg = {
      name: 'x',
      scripts: {
        ...removed,
        'dup:check':
          'node .agents/scripts/check-baselines.js --gate duplication',
        'crap:update': 'node .agents/scripts/update-crap-baseline.js',
      },
    };
    const kept = { targetDirs: ['src'], floors: { '*': { percentage: 9 } } };
    const root = project({
      '.agentrc.json': configWith({
        ...kept,
        baselinePath: 'quality/dup.json',
      }),
      '.agentrc.local.json': {
        delivery: {
          quality: { gates: { duplication: { scanHeapMb: 8192 } } },
        },
      },
      'package.json': pkg,
      'quality/dup.json': { rows: [] },
      [DEFAULT_BASELINE]: { rows: [] },
      'baselines/crap.json': { rows: [] },
    });
    const validate = getAgentrcValidator();
    assert.equal(validate(readJson(root, '.agentrc.json')), false);

    const lines = upgrade(root);

    const config = readJson(root, '.agentrc.json');
    assert.equal(validate(config), true, JSON.stringify(validate.errors));
    assert.deepEqual(config.delivery.quality.gates.duplication, kept);
    assert.deepEqual(readJson(root, '.agentrc.local.json'), { delivery: {} });
    for (const rel of ['quality/dup.json', DEFAULT_BASELINE]) {
      assert.equal(exists(root, rel), false, rel);
      assert.ok(lines.includes(`  deleted ${rel}`), lines.join('\n'));
    }
    assert.ok(exists(root, 'baselines/crap.json'));
    assert.deepEqual(
      lines
        .map((l) => /package\.json script "([^"]+)"/.exec(l)?.[1])
        .filter(Boolean),
      Object.keys(removed),
    );
    assert.deepEqual(readJson(root, 'package.json'), pkg, 'no script edited');

    const before = snapshot(root);
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(snapshot(root), before);
  });

  it('names the scripts of a project whose baseline file is already gone', () => {
    const root = project({
      '.agentrc.json': configWith({
        targetDirs: ['src'],
        baselinePath: DEFAULT_BASELINE,
      }),
      'package.json': {
        scripts: { dup: 'node .agents/scripts/update-duplication-baseline.js' },
      },
    });
    assert.ok(upgrade(root).some((l) => l.includes('script "dup"')));
    assert.deepEqual(upgrade(root), []);
  });

  it('has nothing to do in a project that never committed one', () => {
    const root = project({
      '.agentrc.json': configWith({ targetDirs: ['src'] }),
      'baselines/crap.json': { rows: [] },
    });
    assert.equal(
      retireDuplicationBaseline.detect({ projectRoot: root }),
      false,
    );
    assert.deepEqual(upgrade(root), []);
  });
});

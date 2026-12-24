/**
 * The maintainability-gate step, run the way an upgrade runs it: over a real
 * project directory, before the retired-key list strips the block it reads.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { getAgentrcValidator } from '../../../../.agents/scripts/lib/config-schema.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { runMigrations } from '../../index.js';
import { retireMaintainabilityGate } from '../retire-maintainability-gate.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const DEFAULT_BASELINE = 'baselines/maintainability.json';

/** A valid config whose quality gates are `gates`. */
const configWith = (gates) => ({
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
  delivery: { quality: { gates } },
});

/** @param {Record<string, object>} files repo-relative path → JSON content */
function project(files) {
  const root = makeTempDir('retire-mi-gate-');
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

describe('the maintainability-gate upgrade step', () => {
  it('leaves a config that loads, with the baseline gone, and nothing for a second run', () => {
    const block = {
      targetDirs: ['src'],
      tolerance: { kind: 'absolute', value: 1 },
    };
    const root = project({
      '.agentrc.json': configWith({
        crap: { targetDirs: ['src'] },
        maintainability: block,
      }),
      '.agentrc.local.json': {
        delivery: {
          quality: { gates: { maintainability: { enabled: false } } },
        },
      },
      [DEFAULT_BASELINE]: { rows: [] },
      'baselines/crap.json': { rows: [] },
    });
    const validate = getAgentrcValidator();
    assert.equal(validate(readJson(root, '.agentrc.json')), false);

    const lines = upgrade(root);

    assert.equal(validate(readJson(root, '.agentrc.json')), true);
    assert.deepEqual(readJson(root, '.agentrc.json').delivery.quality.gates, {
      crap: { targetDirs: ['src'] },
    });
    assert.deepEqual(readJson(root, '.agentrc.local.json'), { delivery: {} });
    assert.equal(exists(root, DEFAULT_BASELINE), false);
    assert.ok(exists(root, 'baselines/crap.json'));
    assert.ok(
      lines.includes(`  deleted ${DEFAULT_BASELINE}`),
      lines.join('\n'),
    );
    assert.ok(
      !lines.some((l) => l.includes('cyclomatic check scanned')),
      'the same directories need no line',
    );

    const before = snapshot(root);
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(snapshot(root), before);
  });

  it('deletes the baseline the block names, but nothing outside the project', () => {
    const outside = project({ 'keep.json': {} });
    const root = project({
      '.agentrc.json': configWith({
        crap: { targetDirs: ['src'] },
        maintainability: {
          baselinePath: 'quality/mi.json',
          targetDirs: ['src'],
        },
      }),
      '.agentrc.local.json': {
        delivery: {
          quality: {
            gates: {
              maintainability: {
                baselinePath: path.join(
                  '..',
                  path.basename(outside),
                  'keep.json',
                ),
              },
            },
          },
        },
      },
      'quality/mi.json': { rows: [] },
    });
    upgrade(root);
    assert.equal(exists(root, 'quality/mi.json'), false);
    assert.ok(exists(outside, 'keep.json'));
  });

  it('prints the old and new cyclomatic directories when they differ', () => {
    const root = project({
      '.agentrc.json': configWith({
        crap: { targetDirs: ['src'] },
        maintainability: { targetDirs: ['src', 'tools'] },
      }),
    });
    const lines = upgrade(root);
    assert.ok(
      lines.some((l) =>
        /scanned src, tools and now scans src; .*gates\.crap\.targetDirs/.test(
          l,
        ),
      ),
      lines.join('\n'),
    );
  });

  it('prints them for a config without a CRAP gate, and writes no CRAP block', () => {
    const root = project({
      '.agentrc.json': configWith({
        maintainability: { targetDirs: ['src'] },
        coverage: { enabled: true },
      }),
    });
    const lines = upgrade(root);
    assert.ok(
      lines.some((l) =>
        /scanned src and now scans src \(no CRAP gate is configured\)/.test(l),
      ),
      lines.join('\n'),
    );
    assert.deepEqual(readJson(root, '.agentrc.json').delivery.quality.gates, {
      coverage: { enabled: true },
    });
  });

  it('names each npm script that calls a removed command and edits none', () => {
    const removed = {
      'mi:update': 'node .agents/scripts/update-maintainability-baseline.js',
      'mi:check':
        'node .agents/scripts/check-baselines.js --format text --gate crap,maintainability',
      'mi:preview':
        'node .agents/scripts/quality-preview.js --staged --only mi',
      'mi:ack': 'MAINTAINABILITY_REFRESH=1 npm run baselines:check',
    };
    const kept = {
      'crap:preview': 'node .agents/scripts/quality-preview.js --only crap',
      'baselines:check': 'node .agents/scripts/check-baselines.js --gate crap',
      'mi:scan': 'node tools/scan.js --only mi',
    };
    const pkg = { name: 'x', scripts: { ...removed, ...kept } };
    const root = project({
      '.agentrc.json': configWith({
        crap: { targetDirs: ['src'] },
        maintainability: { targetDirs: ['src'] },
      }),
      'package.json': pkg,
    });
    const named = upgrade(root)
      .map((l) => /package\.json script "([^"]+)"/.exec(l)?.[1])
      .filter(Boolean);
    assert.deepEqual(named, Object.keys(removed));
    assert.deepEqual(readJson(root, 'package.json'), pkg);
  });

  it('has nothing to do in a project that never used the gate', () => {
    const root = project({
      '.agentrc.json': configWith({ crap: { targetDirs: ['src'] } }),
      'baselines/crap.json': { rows: [] },
    });
    assert.equal(
      retireMaintainabilityGate.detect({ projectRoot: root }),
      false,
    );
    assert.deepEqual(upgrade(root), []);
  });
});

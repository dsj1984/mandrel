import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeCrapPreviewScan } from '../../../.agents/scripts/lib/baselines/crap-preview-scan.js';
import {
  compareCrap,
  compare as compareCrapKind,
  rollup as crapRollup,
  worsening,
} from '../../../.agents/scripts/lib/baselines/kinds/crap.js';
import { getQuality } from '../../../.agents/scripts/lib/config/quality.js';
import { resolveConfig } from '../../../.agents/scripts/lib/config-resolver.js';
import { applyTolerance } from '../../../.agents/scripts/lib/orchestration/check-baselines/phases/compare.js';
import { compareToFloor } from '../../../.agents/scripts/lib/orchestration/check-baselines/phases/floors.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { runCli } from '../../../.agents/scripts/quality-preview.js';

const REPO = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const COVERAGE = 'coverage/coverage-final.json';
const REL = 'src/mod.js';
// Cyclomatic complexity 4: a fully covered method scores CRAP 4.
const SOURCE = [
  'export function branchy(n) {',
  "  if (n < 0) return 'a';",
  "  if (n === 0) return 'b';",
  "  if (n < 10) return 'c';",
  "  return 'd';",
  '}',
  '',
].join('\n');

/** A tree with no coverage artifact, or with an unstamped (stale) 0% one. */
function plant({ staleArtifact = false } = {}) {
  const cwd = fs.realpathSync(makeTempDir('crap-preview-floor-'));
  fs.mkdirSync(path.join(cwd, 'src'));
  const abs = path.join(cwd, REL);
  fs.writeFileSync(abs, SOURCE);
  if (staleArtifact) {
    const span = { start: { line: 1, column: 0 }, end: { line: 6, column: 1 } };
    fs.mkdirSync(path.join(cwd, 'coverage'));
    fs.writeFileSync(
      path.join(cwd, COVERAGE),
      JSON.stringify({
        [abs]: {
          path: abs,
          statementMap: { 0: span },
          s: { 0: 0 },
          fnMap: { 0: { name: 'branchy', decl: span, loc: span } },
          f: { 0: 0 },
          branchMap: {},
          b: {},
        },
      }),
    );
  }
  return cwd;
}

const crapConfig = (extra = {}) => ({
  targetDirs: ['src'],
  ignoreGlobs: [],
  requireCoverage: true,
  newMethodCeiling: 30,
  tolerance: 0,
  coveragePath: COVERAGE,
  ...extra,
});

const baselineAt = (crap) => ({
  rows: [{ file: REL, method: 'branchy', crap }],
});

const floorScan = (
  cwd,
  { crap = crapConfig(), baseline, coverageArtifact } = {},
) =>
  computeCrapPreviewScan({
    crap,
    cwd,
    scopeSet: new Set([REL]),
    scope: 'diff',
    diffRef: 'origin/main',
    baseline,
    crapFloor: true,
    ...(coverageArtifact ? { coverageArtifact } : {}),
  });

function capture() {
  return {
    text: '',
    write(s) {
      this.text += s;
    },
  };
}

describe('quality-preview --crap-floor reports guaranteed violations (AC-1)', () => {
  it('a baselined method whose complexity exceeds its baseline CRAP fails, named', async () => {
    const cwd = plant();
    const stdout = capture();
    const seen = [];
    const { exitCode } = await runCli({
      argv: [
        '--only',
        'crap',
        '--crap-floor',
        '--changed-since',
        'origin/main',
      ],
      cwd,
      stdout,
      stderr: capture(),
      runCrap: (args) => {
        seen.push(args.crapFloor);
        return floorScan(cwd, { baseline: baselineAt(1) });
      },
    });
    assert.deepEqual(seen, [true]);
    assert.equal(exitCode, 1);
    assert.match(
      stdout.text,
      /\[crap-floor\] src\/mod\.js::branchy \(line 1\) complexity 4 > baseline CRAP 1\.00/,
    );
  });

  it('a new method whose complexity exceeds newMethodCeiling fails', async () => {
    const over = await floorScan(plant(), {
      crap: crapConfig({ newMethodCeiling: 3 }),
      baseline: { rows: [] },
    });
    assert.equal(over.exitCode, 1);
    assert.equal(over.envelope.floor, true);
    assert.equal(over.envelope.violations[0].kind, 'new');
    assert.equal(over.envelope.violations[0].method, 'branchy');
    const at = await floorScan(plant(), {
      crap: crapConfig({ newMethodCeiling: 4 }),
      baseline: { rows: [] },
    });
    assert.equal(at.exitCode, 0);
  });

  it('without the flag the argv threads crapFloor: false', async () => {
    const seen = [];
    await runCli({
      argv: ['--only', 'crap'],
      cwd: plant(),
      stdout: capture(),
      stderr: capture(),
      runCrap: async (args) => {
        seen.push(args.crapFloor);
        return { exitCode: 0, envelope: null };
      },
    });
    assert.deepEqual(seen, [false]);
  });
});

describe('the floor never reports what a full capture would pass (AC-2)', () => {
  it('complexity at baseline CRAP, or within tolerance of it, is clean', async () => {
    const at = await floorScan(plant(), { baseline: baselineAt(4) });
    assert.equal(at.exitCode, 0);
    assert.deepEqual(at.envelope.violations, []);
    const within = await floorScan(plant(), {
      crap: crapConfig({ tolerance: 2 }),
      baseline: baselineAt(2),
    });
    assert.equal(within.exitCode, 0);
  });

  it('a partially covered method whose measured CRAP rises is not a floor finding', async () => {
    const cwd = plant({ staleArtifact: true });
    const floor = await floorScan(cwd, { baseline: baselineAt(4) });
    assert.equal(floor.exitCode, 0);
    assert.equal(floor.envelope.floor, true);
    const measured = await floorScan(cwd, {
      baseline: baselineAt(4),
      coverageArtifact: path.join(cwd, COVERAGE),
    });
    assert.equal(measured.exitCode, 1, 'measured at 0% the CRAP is 20');
    assert.equal(measured.envelope.floor, undefined);
  });
});

describe("this repository's CRAP tolerance (AC-4)", () => {
  const config = resolveConfig({ cwd: REPO });
  const gate = config.delivery.quality.gates.crap;
  const previewTolerance = getQuality(config).crap.tolerance;
  const row = (crap) => ({
    file: REL,
    method: 'm',
    cyclomatic: 5,
    coverage: 0.9,
    crap,
  });
  const previewFails = (rise) =>
    compareCrap({
      currentRows: [row(10 + rise)],
      baselineRows: [{ file: REL, method: 'm', crap: 10 }],
      newMethodCeiling: 30,
      tolerance: previewTolerance,
    }).regressions > 0;
  const checkBaselinesFails = (rise) => {
    const raw = compareCrapKind(
      { rows: [{ path: REL, method: 'm', crap: 10 + rise }] },
      { rows: [{ path: REL, method: 'm', crap: 10 }] },
    );
    return (
      applyTolerance(raw, gate.tolerance, { worsening }).regressions.length > 0
    );
  };

  it('a rise of 2 passes the preview and check-baselines', () => {
    assert.equal(previewFails(2), false);
    assert.equal(checkBaselinesFails(2), false);
  });

  it('a rise of 3 fails both', () => {
    assert.equal(previewFails(3), true);
    assert.equal(checkBaselinesFails(3), true);
  });

  it('a method above the methodsAbove20 floor fails whatever its rise', () => {
    const aggregate = crapRollup([{ path: REL, method: 'm', crap: 21 }])['*'];
    const breaches = compareToFloor('crap', aggregate, gate.floors['*']);
    assert.deepEqual(
      breaches.map((b) => b.axis),
      ['methodsAbove20'],
    );
  });
});

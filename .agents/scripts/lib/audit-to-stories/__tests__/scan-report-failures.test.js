/**
 * An audit report that is not valid.
 *
 * `--scan` lists it on `summary.reportFailures[]` and reads none of its
 * findings; `--auto` refuses to file anything at all. Driven as a real
 * subprocess through the shipped CLI, so the exit code and the empty stdout
 * are the ones a sweep sees.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from '../../test-temp.js';
import {
  renderSemanticKeyFooter,
  withFingerprints,
} from '../finding-adapter.js';
import { findingsOfReport } from '../read-report.js';
import {
  auditFinding,
  auditReport,
  plantReport,
} from './fixtures/audit-report.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../../..');
const CLI = path.join(REPO_ROOT, '.agents/scripts/audit-to-stories.js');
const REPORTS = 'audits/audit-*-results.md';

let workDir;

before(() => {
  workDir = makeTempDir('audit-report-failures-');
});

after(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

/** @returns {string} a directory holding one security report. */
function plant(name, overrides) {
  const cwd = path.join(workDir, name);
  plantReport(path.join(cwd, 'audits'), overrides);
  return cwd;
}

function run(cwd, args) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [CLI, ...args, '--no-provider', '--glob', REPORTS],
    { cwd, encoding: 'utf8' },
  );
  return { status, stdout, stderr };
}

const SCAN = ['--scan', '--severity', 'all'];

describe('an invalid report', () => {
  /** One valid report beside one with a severity of its own invention. */
  function plantMixed(name) {
    const cwd = plant(name, {
      findings: [auditFinding(), auditFinding({ severity: 'Spicy' })],
    });
    plantReport(path.join(cwd, 'audits'), {
      lens: 'lean',
      findings: [auditFinding({ title: 'Reinvented helper' })],
    });
    return cwd;
  }

  it('is listed by --scan with every problem, and none of its findings is read', () => {
    const { status, stdout, stderr } = run(plantMixed('scan'), SCAN);
    assert.equal(status, 0, '--scan stays a diagnostic pass');
    const { findings, summary } = JSON.parse(stdout);
    assert.deepEqual(summary.reportFailures, [
      {
        sourceReport: path.join('audits', 'audit-security-results.json'),
        kind: 'invalid-report',
        problems: [
          'findings[1].severity must be one of critical, high, medium, low, info',
        ],
      },
    ]);
    assert.deepEqual(
      findings.map((f) => f.title),
      ['`src/auth/login.js` — Reinvented helper'],
    );
    assert.match(stderr, /audit-security-results\.json/);
    assert.match(stderr, /findings\[1\]\.severity must be one of/);
  });

  it('stops --auto before anything is filed', () => {
    for (const mode of [['--auto'], ['--auto', '--dry-run']]) {
      const { status, stdout, stderr } = run(plantMixed('auto'), mode);
      assert.notEqual(status, 0);
      assert.equal(stdout, '', 'no summary and no group key to file');
      assert.match(stderr, /nothing was filed/);
      assert.match(stderr, /audit-security-results\.json/);
    }
  });

  it('includes one that is not JSON at all', () => {
    const cwd = plant('broken');
    const file = path.join(cwd, 'audits', 'audit-security-results.json');
    fs.writeFileSync(file, '# Security Audit Report\n');
    const { status, stdout } = run(cwd, SCAN);
    assert.equal(status, 0);
    const [failure] = JSON.parse(stdout).summary.reportFailures;
    assert.equal(failure.kind, 'invalid-report');
    assert.match(failure.problems[0], /^the file is not valid JSON: /);
    assert.notEqual(run(cwd, ['--auto']).status, 0);
  });
});

/** A corpus issue located at the planted finding's file, not its identity. */
function locatedIssue(number, stateReason) {
  const [finding] = findingsOfReport(
    auditReport(),
    'audit-security-results.json',
  );
  const reworded = { ...finding, normalisedTitle: 'an older wording' };
  return {
    number,
    state: 'closed',
    state_reason: stateReason,
    body: renderSemanticKeyFooter(withFingerprints([reworded])),
  };
}

describe('dedup — close reason of a location-only match', () => {
  function scanAgainst(name, issues) {
    const cwd = plant(name);
    fs.writeFileSync(path.join(cwd, 'issues.json'), JSON.stringify(issues));
    const { status, stdout } = run(cwd, [
      ...SCAN,
      '--issues-file',
      'issues.json',
    ]);
    assert.equal(status, 0);
    return JSON.parse(stdout);
  }

  it('AC-1, AC-6: a completed neighbour from --issues-file classifies create and names it', () => {
    const plan = scanAgainst('prior-completed', [
      locatedIssue(4784, 'COMPLETED'),
    ]);
    assert.equal(plan.classifications[0].action, 'create');
    assert.deepEqual(plan.classifications[0].priorIssues, [
      { number: 4784, state: 'closed', stateReason: 'completed' },
    ]);
    assert.equal(plan.summary.create, 1);
    assert.equal(plan.summary.createWithPriorIssues, 1);
    assert.equal(plan.summary.skipReoccurring, 0);
  });

  it('AC-3: a neighbour with no close reason still classifies skip-reoccurring', () => {
    const plan = scanAgainst('prior-unknown', [locatedIssue(4785, undefined)]);
    assert.equal(plan.classifications[0].action, 'skip-reoccurring');
  });
});

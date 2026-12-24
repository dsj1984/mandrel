/**
 * A failed label listing stops the run.
 *
 * Driven as a real subprocess, so the exit code and stderr are the ones a
 * sweep sees. The failing listing is injected via the
 * `AUDIT_TO_STORIES_PROVIDER_FIXTURE` seam.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from '../../test-temp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../../..');
const CLI = path.join(REPO_ROOT, '.agents/scripts/audit-to-stories.js');
const FIXTURE_PROVIDER = path.join(
  HERE,
  'fixtures/failing-listing-provider.js',
);

const FIXTURE = `# Audit: Security

## Executive Summary

Severity tally: Critical 0 / High 4 / Medium 0 / Low 0

## Detailed Findings

### SQLi in login handler
- **Severity:** High
- **Location:** \`src/auth/login.js:42\`
- **Dimension:** security
- **Current State:** The login query concatenates user input.
- **Recommendation:** Parameterise the query.

### Missing authz check on report export
- **Severity:** High
- **Location:** \`src/report/export.js:19\`
- **Dimension:** security
- **Current State:** No ownership check before export.
- **Recommendation:** Verify ownership server-side.

### Unbounded fan-out in scheduler
- **Severity:** High
- **Location:** \`src/sched/core.js:88\`
- **Dimension:** performance
- **Current State:** The scheduler issues one call per item with no budget.
- **Recommendation:** Add a budget.

### Non-atomic write in ledger
- **Severity:** High
- **Location:** \`src/ledger/write.js:5\`
- **Dimension:** performance
- **Current State:** Write is not atomic.
- **Recommendation:** Write-then-rename.
`;

let workDir;

before(() => {
  workDir = makeTempDir('audit-listing-fail-');
  const auditsDir = path.join(workDir, 'audits');
  fs.mkdirSync(auditsDir, { recursive: true });
  fs.writeFileSync(path.join(auditsDir, 'audit-security-results.md'), FIXTURE);
});

after(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

function runCli(args, env = {}) {
  return spawnSync(
    process.execPath,
    [CLI, ...args, '--glob', 'audits/*.md', '--out', 'out.json'],
    {
      cwd: workDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        AUDIT_TO_STORIES_PROVIDER_FIXTURE: FIXTURE_PROVIDER,
        ...env,
      },
    },
  );
}

const outFile = () => path.join(workDir, 'out.json');

for (const mode of [['--scan'], ['--auto'], ['--auto', '--dry-run']]) {
  test(`${mode.join(' ')} stops on a failed listing, naming it and both ways on`, () => {
    const run = runCli(mode);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /dedup listing failed: .*HTTP 502/);
    assert.match(run.stderr, /--issues-file/);
    assert.match(run.stderr, /--no-provider/);
    assert.equal(run.stdout, '', 'no plan and no summary');
    assert.equal(fs.existsSync(outFile()), false, 'nothing was written');
  });
}

test('a used-up rate limit names both ways on too', () => {
  const run = runCli(['--auto'], {
    AUDIT_TO_STORIES_FIXTURE_ERROR:
      'gh: HTTP 403\nGitHub API rate limit exceeded (core): it resets at 9:00\nretry later',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /rate limit exceeded/);
  assert.match(run.stderr, /--issues-file/);
  assert.match(run.stderr, /--no-provider/);
});

test('both ways on complete: a supplied corpus, and an unchecked run', () => {
  const corpus = path.join(workDir, 'issues.json');
  fs.writeFileSync(corpus, '[]');
  const ways = [
    ['--issues-file', corpus],
    ['--no-provider'],
    ['--no-provider', '--issues-file', corpus],
  ];
  for (const way of ways) {
    const run = runCli(['--auto', '--dry-run', ...way]);
    assert.equal(run.status, 0, run.stderr);
    const summary = JSON.parse(fs.readFileSync(outFile(), 'utf8'));
    assert.equal(summary.totals.create, 4);
    fs.rmSync(outFile());
  }
});

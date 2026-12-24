/**
 * The CI digest and the verdict on a green against it: the head SHA decides,
 * a recorded allowance admits one green on the same head, and a digest that
 * records only advisory reds is no digest.
 */

import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { setGraphqlAvailability } from '../../../.agents/scripts/lib/gh-exec.js';
import { Logger } from '../../../.agents/scripts/lib/Logger.js';
import { recordRequiredRed } from '../../../.agents/scripts/lib/orchestration/ci-red-handling.js';
import {
  classifyGreenVerdict,
  formatRerunViolation,
  readCiDigest,
  recordRerunAllowance,
  resolvePrHeadSha,
  retireCiDigest,
  writeCiDigest,
} from '../../../.agents/scripts/lib/orchestration/ci-rerun-guard.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

async function withTempRoot(fn) {
  const dir = makeTempDir('mandrel-rerun-guard-');
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A digest as the red path would have written it. */
function seedDigest(tempRoot, storyId, digest) {
  const file = path.join(tempRoot, `story-${storyId}-ci-digest.json`);
  writeFileSync(file, JSON.stringify(digest, null, 2));
  writeFileSync(path.join(tempRoot, `story-${storyId}-ci-digest.md`), '# seed');
  return file;
}

function readDigest(tempRoot, storyId) {
  return JSON.parse(
    readFileSync(
      path.join(tempRoot, `story-${storyId}-ci-digest.json`),
      'utf8',
    ),
  );
}

describe('ci-rerun-guard units', () => {
  it('classifyGreenVerdict discriminates on the head SHA', () => {
    assert.equal(
      classifyGreenVerdict({ digest: null, headSha: 'a' }).verdict,
      'clean',
    );
    assert.equal(
      classifyGreenVerdict({ digest: { headSha: 'a' }, headSha: 'a' }).verdict,
      'rerun',
    );
    assert.equal(
      classifyGreenVerdict({ digest: { headSha: 'a' }, headSha: 'b' }).verdict,
      'fix-at-source',
    );
    assert.equal(
      classifyGreenVerdict({ digest: { headSha: 'a' }, headSha: null }).verdict,
      'unverifiable',
    );
    assert.equal(
      classifyGreenVerdict({ digest: {}, headSha: 'a' }).verdict,
      'unverifiable',
    );
  });

  it('the digest steers the operator to a coarse bucket', async () => {
    await withTempRoot(async (tempRoot) => {
      const scope = { storyId: 6469, tempRoot, cwd: tempRoot };
      for (const [name, bucket] of [
        ['lint', 'lint'],
        ['baselines', 'baseline'],
        ['Validate and Test', 'test'],
        ['typecheck', 'build'],
        ['mystery-gate', 'unknown'],
      ]) {
        writeCiDigest({
          ...scope,
          prNumber: 1,
          prRef: '1',
          failures: [{ name, outcome: 'failure' }],
          checkRunFn: () => null,
          logTailFn: () => '',
        });
        assert.equal(readCiDigest(scope).classification, bucket);
      }
    });
  });

  it('resolvePrHeadSha reads headRefOid and degrades to null', () => {
    assert.equal(
      resolvePrHeadSha({
        prRef: '1',
        cwd: '.',
        spawnFn: () => ({
          status: 0,
          stdout: JSON.stringify({ headRefOid: 'abc' }),
        }),
      }),
      'abc',
    );
    assert.equal(
      resolvePrHeadSha({
        prRef: '1',
        cwd: '.',
        spawnFn: () => ({ status: 1, stdout: '', stderr: 'boom' }),
      }),
      null,
    );
    assert.equal(
      resolvePrHeadSha({
        prRef: '1',
        cwd: '.',
        spawnFn: () => ({ status: 0, stdout: 'not json' }),
      }),
      null,
    );
  });
});

describe('the digest file', () => {
  const read = (tempRoot) =>
    readCiDigest({ storyId: 6469, tempRoot, cwd: tempRoot });

  it('an older digest recording only advisory reds reads as absent (Story #6469)', async () => {
    await withTempRoot(async (tempRoot) => {
      const advisory = { name: 'bundle', outcome: 'failure', required: false };
      const required = { name: 'ci', outcome: 'failure', required: true };
      seedDigest(tempRoot, 6469, { headSha: 'a', allFailures: [advisory] });
      assert.equal(read(tempRoot), null);
      for (const allFailures of [[advisory, required], [{ name: 'ci' }], []]) {
        seedDigest(tempRoot, 6469, { headSha: 'a', allFailures });
        assert.equal(read(tempRoot).headSha, 'a', JSON.stringify(allFailures));
      }
    });
  });

  it('is written only after the disarm, the race-free moment', async () => {
    await withTempRoot(async (tempRoot) => {
      const order = [];
      const record = await recordRequiredRed({
        storyId: 6469,
        prNumber: 1,
        prRef: '1',
        failures: [{ name: 'ci', outcome: 'failure' }],
        tempRoot,
        cwd: tempRoot,
        headShaFn: () => 'probed-sha',
        disarmFn: async () => {
          order.push('disarm');
          return { disarmed: true, detail: 'ok' };
        },
        writeDigestFn: (args) => {
          order.push('digest');
          return writeCiDigest({
            ...args,
            checkRunFn: () => ({}),
            logTailFn: () => '',
          });
        },
      });
      assert.deepEqual(order, ['disarm', 'digest']);
      assert.equal(record.headSha, 'probed-sha');
      assert.equal(read(tempRoot).headSha, 'probed-sha');
    });
  });

  it('reports a digest it could not write, never throwing', async () => {
    for (const thrown of [new Error('EACCES'), 'EACCES']) {
      const warnings = [];
      const record = await recordRequiredRed({
        storyId: 6469,
        prNumber: 1,
        prRef: '1',
        failures: [],
        headSha: 'a',
        disarmFn: async () => ({ disarmed: true }),
        writeDigestFn: () => {
          throw thrown;
        },
        logger: { warn: (line) => warnings.push(line) },
      });
      assert.equal(record.digestError, 'EACCES');
      assert.equal(warnings.length, 1);
    }
  });

  it('is not written without a Story, though the red is still disarmed', async () => {
    let disarms = 0;
    const record = await recordRequiredRed({
      prNumber: 1,
      prRef: '1',
      failures: [{ name: 'ci', outcome: 'failure' }],
      tempRoot: 'temp',
      cwd: '/repo',
      headShaFn: () => assert.fail('no digest needs the head'),
      disarmFn: async () => {
        disarms += 1;
        return { disarmed: true };
      },
    });
    assert.equal(disarms, 1);
    assert.equal(record.digestPaths, null);
    assert.equal(record.headSha, null);
  });

  it('is retired as a pair, and retiring an absent one is not an error', async () => {
    await withTempRoot(async (tempRoot) => {
      const file = seedDigest(tempRoot, 6469, { headSha: 'a' });
      const scope = { storyId: 6469, tempRoot, cwd: tempRoot };
      const { mdPath } = retireCiDigest(scope);
      assert.equal(existsSync(file), false);
      assert.equal(existsSync(mdPath), false);
      assert.ok(retireCiDigest(scope));
      assert.equal(retireCiDigest({ ...scope, storyId: null }), null);
    });
  });
});

describe('formatRerunViolation', () => {
  const body = (overrides) =>
    formatRerunViolation({
      digest: {
        failingCheck: 'test',
        runUrl: 'https://github.com/o/r/actions/runs/9',
        classification: 'test',
        logTail: '\n  AssertionError: expected 1 to equal 2\nmore\n',
      },
      headSha: 'sha',
      prNumber: 12,
      storyId: 6469,
      reason: 'green on the SAME head SHA',
      resumeCommand: 'node resume.js',
      ...overrides,
    });

  it('carries the run link, the failure signature and the way on', () => {
    const text = body();
    assert.match(text, /Forbidden CI re-run detected/);
    assert.match(text, /runs\/9/);
    assert.match(text, /AssertionError: expected 1 to equal 2/);
    assert.match(text, /file-ci-gap\.js --story 6469/);
    assert.match(text, /pre-existing\|capacity\|unreproducible-tier/);
    assert.match(text, /governance-label/);
    assert.match(text, /```bash\nnode resume\.js\n```/);
    assert.match(text, /so nothing merged/);
  });

  it('says so when the head could not be disarmed', () => {
    const text = body({
      digest: { failingCheck: 'test', runId: '9' },
      headSha: null,
      disarm: { disarmed: false, detail: 'HTTP 403' },
    });
    assert.match(text, /could \*\*not\*\* be disarmed \(HTTP 403\)/);
    assert.doesNotMatch(text, /nothing merged/);
    assert.match(text, /run id 9/);
    assert.match(text, /Head SHA:\*\* unresolved/);
  });
});

/**
 * The one rerun a recorded verdict buys. `capacity` and
 * `unreproducible-tier` name proven *environmental* failures, so no commit on
 * the branch can move the head SHA to clear them. The allowance is earned by the
 * FILING, not by the claim, and it is spent the moment it is honoured.
 */
describe('one rerun after a recorded verdict (Story #5343)', () => {
  const ALLOWED = {
    storyId: 5343,
    prNumber: 5343,
    headSha: 'same-sha',
    failingCheck: 'Validate and Test',
    runId: '9001',
    runUrl: 'https://github.com/o/r/actions/runs/9001',
    classification: 'test',
    logTail: 'forkpty/sudo: Device not configured',
    priorReds: [],
    rerunAllowance: {
      verdict: 'capacity',
      headSha: 'same-sha',
      recordedAt: '2026-09-17T00:00:00.000Z',
    },
  };

  it('classifies a same-SHA green as rerun-permitted when the allowance matches', () => {
    for (const verdict of ['capacity', 'unreproducible-tier']) {
      const out = classifyGreenVerdict({
        digest: {
          headSha: 'a',
          rerunAllowance: { verdict, headSha: 'a' },
        },
        headSha: 'a',
      });
      assert.equal(out.verdict, 'rerun-permitted');
      assert.match(out.reason, new RegExp(verdict));
    }
  });

  it('refuses an allowance that is not one', () => {
    const cases = [
      // Earned on a different head — the red being adjudicated is not the one
      // that was filed for.
      { verdict: 'capacity', headSha: 'other' },
      // pre-existing reproduces on main: a real defect, not an environment.
      { verdict: 'pre-existing', headSha: 'a' },
      { verdict: 'defect-in-diff', headSha: 'a' },
      null,
      'capacity',
    ];
    for (const rerunAllowance of cases) {
      assert.equal(
        classifyGreenVerdict({
          digest: { headSha: 'a', rerunAllowance },
          headSha: 'a',
        }).verdict,
        'rerun',
        `expected a block for ${JSON.stringify(rerunAllowance)}`,
      );
    }
  });

  it('recordRerunAllowance stamps the digest only for the two verdicts', async () => {
    await withTempRoot(async (tempRoot) => {
      seedDigest(tempRoot, 5343, { ...ALLOWED, rerunAllowance: undefined });

      assert.equal(
        recordRerunAllowance({
          storyId: 5343,
          verdict: 'pre-existing',
          tempRoot,
          cwd: process.cwd(),
        }),
        null,
      );
      assert.equal(readDigest(tempRoot, 5343).rerunAllowance, undefined);

      const stamped = recordRerunAllowance({
        storyId: 5343,
        verdict: 'capacity',
        tempRoot,
        cwd: process.cwd(),
      });
      assert.equal(stamped.verdict, 'capacity');
      // Keyed on the digest's OWN head, never on a head the caller asserts.
      assert.equal(stamped.headSha, 'same-sha');
      const onDisk = readDigest(tempRoot, 5343);
      assert.deepEqual(onDisk.rerunAllowance, stamped);
      assert.equal(onDisk.failingCheck, 'Validate and Test', 'digest intact');
    });
  });

  it('a truncated digest reads as absent with a warning, and the stamp leaves it alone', async (t) => {
    await withTempRoot(async (tempRoot) => {
      const file = seedDigest(tempRoot, 5343, ALLOWED);
      writeFileSync(file, '{"headSha":"same-');
      const warn = t.mock.method(Logger, 'warn', () => {});

      assert.equal(
        readCiDigest({ storyId: 5343, tempRoot, cwd: process.cwd() }),
        null,
      );
      assert.equal(
        recordRerunAllowance({
          storyId: 5343,
          verdict: 'capacity',
          tempRoot,
          cwd: process.cwd(),
        }),
        null,
      );
      assert.equal(warn.mock.callCount(), 2);
      assert.match(
        warn.mock.calls[0].arguments[0],
        /unreadable CI digest .*story-5343-ci-digest\.json/,
      );
      assert.equal(readFileSync(file, 'utf8'), '{"headSha":"same-');
    });
  });

  it('records nothing when there is no digest to stamp', async () => {
    await withTempRoot(async (tempRoot) => {
      assert.equal(
        recordRerunAllowance({
          storyId: 5343,
          verdict: 'capacity',
          tempRoot,
          cwd: process.cwd(),
        }),
        null,
      );
    });
  });
});

/**
 * With GraphQL blocked the guard's `gh` reads go over REST:
 * `gh pr view` / `gh pr checks` need GraphQL, so neither is spawned.
 */
describe('ci-rerun-guard over the REST transport (Story #5793)', () => {
  function restSpawn() {
    const argvs = [];
    const spawnFn = (_cmd, args) => {
      argvs.push(args);
      if (args[1] === 'repos/{owner}/{repo}/pulls/12') {
        return {
          status: 0,
          stdout: JSON.stringify({ head: { sha: 'sha12' } }),
        };
      }
      if (
        args[1] === 'repos/{owner}/{repo}/commits/sha12/check-runs?per_page=100'
      ) {
        return {
          status: 0,
          stdout: JSON.stringify({
            check_runs: [
              {
                name: 'test',
                conclusion: 'failure',
                details_url: 'https://github.com/o/r/actions/runs/4242/job/1',
              },
            ],
          }),
        };
      }
      return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    };
    return { argvs, spawnFn };
  }

  it('reads the head SHA and the failing run without a gh pr subcommand', (t) => {
    t.after(() => setGraphqlAvailability(null));
    setGraphqlAvailability({ verdict: 'unavailable' });
    const { argvs, spawnFn } = restSpawn();
    assert.equal(
      resolvePrHeadSha({
        prRef: 'https://github.com/o/r/pull/12',
        cwd: '.',
        spawnFn,
      }),
      'sha12',
    );
    assert.equal(
      resolvePrHeadSha({ prRef: 'story-12', cwd: '.', spawnFn }),
      null,
    );
    const tempRoot = makeTempDir('mandrel-rest-digest-');
    try {
      const out = writeCiDigest({
        storyId: 5793,
        prNumber: 12,
        headSha: 'sha12',
        failures: [{ name: 'test', outcome: 'failure' }],
        tempRoot,
        cwd: tempRoot,
        prRef: '12',
        logTailFn: () => '',
        spawnFn,
      });
      const digest = JSON.parse(readFileSync(out.jsonPath, 'utf8'));
      assert.equal(digest.runId, '4242');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    assert.ok(
      argvs.every((a) => a[0] === 'api'),
      'no gh pr subcommand',
    );
  });
});

describe('writeCiDigest — same-name check attribution', () => {
  const STORY = 5945;
  const HEAD = 'abc1234def';
  const RUNS = 'https://github.com/o/r/actions/runs';
  let tempRoot;
  beforeEach(() => {
    tempRoot = makeTempDir('mandrel-5945-');
  });
  afterEach(() => rmSync(tempRoot, { recursive: true, force: true }));

  function digestFrom(rows, failure) {
    const spawnFn = (_file, args) => ({
      status: 0,
      stdout: args[0] === 'pr' ? JSON.stringify(rows) : '',
      stderr: '',
    });
    writeCiDigest({
      storyId: STORY,
      prNumber: 1,
      headSha: HEAD,
      failures: [failure],
      tempRoot,
      cwd: tempRoot,
      prRef: '1',
      logTailFn: () => '',
      spawnFn,
    });
    return readCiDigest({ storyId: STORY, tempRoot, cwd: tempRoot });
  }

  const failedThenGreen = [
    {
      name: 'migration-guards',
      link: `${RUNS}/100/job/1`,
      bucket: 'fail',
      completedAt: '2026-11-01T10:00:00Z',
    },
    {
      name: 'migration-guards',
      link: `${RUNS}/200/job/2`,
      bucket: 'pass',
      completedAt: '2026-11-01T11:00:00Z',
    },
  ];

  it('names the failed run even when a later same-name run succeeded', () => {
    const digest = digestFrom([...failedThenGreen].reverse(), {
      name: 'migration-guards',
      outcome: 'failure',
    });
    assert.equal(digest.runId, '100');
    assert.equal(digest.runUrl, `${RUNS}/100/job/1`);
  });

  it('records the run the failure itself names over another failed same-name run', () => {
    const rows = [
      {
        name: 'migration-guards',
        link: `${RUNS}/300/job/3`,
        bucket: 'fail',
        completedAt: '2026-11-01T12:00:00Z',
      },
      ...failedThenGreen,
    ];
    const digest = digestFrom(rows, {
      name: 'migration-guards',
      outcome: 'failure',
      runId: 100,
    });
    assert.equal(digest.runId, '100');
    assert.equal(digest.runUrl, `${RUNS}/100/job/1`);
  });

  it('records nulls rather than a green run when no same-name check failed', () => {
    const digest = digestFrom([failedThenGreen[1]], {
      name: 'migration-guards',
      outcome: 'failure',
    });
    assert.equal(digest.runId, null);
    assert.equal(digest.runUrl, null);
  });

  it('admits the same-head green once a governance-label allowance is recorded', () => {
    digestFrom(failedThenGreen, {
      name: 'migration-guards',
      outcome: 'failure',
    });
    const before = readCiDigest({ storyId: STORY, tempRoot, cwd: tempRoot });
    assert.equal(
      classifyGreenVerdict({ digest: before, headSha: HEAD }).verdict,
      'rerun',
    );
    const allowance = recordRerunAllowance({
      storyId: STORY,
      verdict: 'governance-label',
      tempRoot,
      cwd: tempRoot,
      evidence: { label: 'migration:destructive-ok', actor: 'admin' },
    });
    assert.equal(allowance.evidence.label, 'migration:destructive-ok');
    const after = readCiDigest({ storyId: STORY, tempRoot, cwd: tempRoot });
    assert.equal(
      classifyGreenVerdict({ digest: after, headSha: HEAD }).verdict,
      'rerun-permitted',
    );
  });
});

/**
 * `rules/ci-remediation.md` § Verifier forbids re-running a failed job to
 * reach green.
 *
 * The enforcement point is `pr-watch-with-update.js`, and it acts on the
 * FIRST RED — GitHub's auto-merge fires server-side and races any post-green
 * detection. These tests pin the whole contract through `runPrWatch` with
 * every `gh` port injected (no network, no filesystem outside a temp root,
 * no `process.exit`):
 *
 *   - red    → auto-merge disarmed, digest records the head SHA (AC-2)
 *   - red    → a disarm FAILURE is a blocker, not a warning (AC-2)
 *   - green + digest, SAME head → exit 1 + agent::blocked (AC-3)
 *   - green + digest, NEW head  → exit 0, digest retired, re-armed (AC-4)
 *   - green, no digest          → exit 0 unchanged; still-running → 2 (AC-5)
 *   - the failure guidance no longer tells the operator to re-run (AC-6)
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setGraphqlAvailability } from '../../.agents/scripts/lib/gh-exec.js';
import { Logger } from '../../.agents/scripts/lib/Logger.js';
import {
  blockStoryDelivery,
  classifyGreenVerdict,
  formatRerunViolation,
  readCiDigest,
  recordRerunAllowance,
  resolvePrHeadSha,
  writeCiDigest,
} from '../../.agents/scripts/lib/orchestration/ci-rerun-guard.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { runPrWatch } from '../../.agents/scripts/pr-watch-with-update.js';

const RED_CHECKS = {
  status: 0,
  stdout: JSON.stringify([
    { name: 'Validate and Test', state: 'SUCCESS', bucket: 'pass' },
    { name: 'baselines', state: 'FAILURE', bucket: 'fail' },
  ]),
  stderr: '',
};

const GREEN_CHECKS = {
  status: 0,
  stdout: JSON.stringify([
    { name: 'Validate and Test', state: 'SUCCESS', bucket: 'pass' },
    { name: 'baselines', state: 'SUCCESS', bucket: 'pass' },
  ]),
  stderr: '',
};

const CLEAN_VIEW = {
  status: 0,
  stdout: JSON.stringify({ mergeStateStatus: 'CLEAN' }),
  stderr: '',
};

function recorder() {
  const lines = { info: [], warn: [], error: [], print: [] };
  return {
    lines,
    logger: {
      info: (m) => lines.info.push(m),
      warn: (m) => lines.warn.push(m),
      error: (m) => lines.error.push(m),
      debug: () => {},
    },
    print: (l) => lines.print.push(l),
  };
}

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

function watchOpts({ checks, tempRoot, storyId, rec, ...rest }) {
  return {
    prNumber: 4865,
    storyId,
    config: null,
    tempRoot,
    pollIntervalMs: 0,
    maxResumes: 0,
    sleepFn: async () => {},
    ghPrChecksFn: () => checks,
    ghPrViewFn: () => CLEAN_VIEW,
    logger: rec.logger,
    print: rec.print,
    ...rest,
  };
}

describe('no-rerun guard — red path (AC-1, AC-2)', () => {
  it('disarms native auto-merge and records the head SHA on the first red', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      const disarmCalls = [];
      const written = [];
      const code = await runPrWatch(
        watchOpts({
          checks: RED_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => 'red-sha',
          disarmAutoMergeFn: (args) => {
            disarmCalls.push(args);
            return { disarmed: true, alreadyUnarmed: false, detail: 'ok' };
          },
          writeDigestFn: (args) => {
            written.push(args);
            return { jsonPath: '/tmp/d.json', mdPath: '/tmp/d.md' };
          },
          blockDeliveryFn: async () => ({ blocked: true, commented: true }),
        }),
      );

      assert.equal(code, 1, 'a red check still exits 1');
      assert.equal(disarmCalls.length, 1, 'auto-merge is disarmed on red');
      assert.equal(
        written[0].headSha,
        'red-sha',
        'digest carries the head SHA',
      );
      assert.equal(written[0].failures[0].name, 'baselines');

      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.rerunGuard.autoMergeDisarmed, true);
      assert.equal(out.rerunGuard.headSha, 'red-sha');
      assert.equal(out.classification, 'baseline');
    });
  });

  it('treats a disarm FAILURE as a blocker, not a warning', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      const blocks = [];
      const code = await runPrWatch(
        watchOpts({
          checks: RED_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => 'red-sha',
          disarmAutoMergeFn: () => ({
            disarmed: false,
            alreadyUnarmed: false,
            detail: 'gh-exit-1: HTTP 403',
          }),
          writeDigestFn: () => null,
          blockDeliveryFn: async (args) => {
            blocks.push(args);
            return { blocked: true, commented: true };
          },
        }),
      );

      assert.equal(code, 1);
      assert.equal(blocks.length, 1, 'the delivery is routed to blocked');
      assert.match(blocks[0].body, /could not be disarmed/i);
      assert.ok(
        rec.lines.error.some((l) => /BLOCKER/.test(l)),
        'the disarm failure is reported as a blocker',
      );
      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.rerunGuard.autoMergeDisarmed, false);
      assert.equal(out.rerunGuard.blocked, true);
    });
  });

  it('no longer instructs the operator to re-run the suite until green (AC-6)', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      await runPrWatch(
        watchOpts({
          checks: RED_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => 'red-sha',
          disarmAutoMergeFn: () => ({
            disarmed: true,
            alreadyUnarmed: false,
            detail: 'ok',
          }),
          writeDigestFn: () => null,
          blockDeliveryFn: async () => ({ blocked: true, commented: true }),
        }),
      );

      const all = [...rec.lines.error, ...rec.lines.warn, ...rec.lines.info];
      assert.ok(
        !all.some((l) => /re-run the suite/i.test(l)),
        'the forbidden affordance is gone',
      );
      assert.ok(
        all.some((l) => /re-running the failed job is forbidden/i.test(l)),
        'the guidance names the prohibition instead',
      );
    });
  });
});

describe('no-rerun guard — green path (AC-3, AC-4, AC-5)', () => {
  it('blocks a green reached on the SAME head SHA the red was recorded against', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      seedDigest(tempRoot, 4865, {
        storyId: 4865,
        prNumber: 4865,
        headSha: 'same-sha',
        failingCheck: 'baselines',
        runId: '5150',
        runUrl: 'https://github.com/o/r/actions/runs/5150',
        classification: 'baseline',
        logTail: 'crap: methodsAbove20 regressed',
        priorReds: [],
      });
      const blocks = [];
      let reArmed = 0;
      const code = await runPrWatch(
        watchOpts({
          checks: GREEN_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => 'same-sha',
          reArmAutoMergeFn: async () => {
            reArmed += 1;
            return { enabled: true };
          },
          blockDeliveryFn: async (args) => {
            blocks.push(args);
            return { blocked: true, commented: true };
          },
        }),
      );

      assert.equal(code, 1, 'a rerun-green must NOT exit 0');
      assert.equal(reArmed, 0, 'a rerun-green never re-arms auto-merge');
      assert.equal(blocks.length, 1);
      // The block names the filing MECHANISM, not a label to
      // hand-type into `gh issue create`.
      assert.match(blocks[0].body, /file-ci-gap\.js/);
      assert.match(blocks[0].body, /runs\/5150/, 'the run link is carried');
      assert.match(
        blocks[0].body,
        /methodsAbove20 regressed/,
        'the failure signature is carried',
      );
      assert.ok(
        existsSync(path.join(tempRoot, 'story-4865-ci-digest.json')),
        'the unresolved digest is NOT retired by a violation',
      );

      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.green, true);
      assert.equal(out.rerunGuard.verdict, 'rerun');
      assert.equal(out.rerunGuard.blocked, true);
    });
  });

  it('fails closed when the red carries no head SHA to adjudicate against', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      seedDigest(tempRoot, 4865, {
        storyId: 4865,
        prNumber: 4865,
        failingCheck: 'baselines',
        classification: 'baseline',
        logTail: '',
      });
      const code = await runPrWatch(
        watchOpts({
          checks: GREEN_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => 'whatever',
          blockDeliveryFn: async () => ({ blocked: true, commented: true }),
        }),
      );

      assert.equal(code, 1);
      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.rerunGuard.verdict, 'unverifiable');
    });
  });

  it('lets a green on a NEW head SHA through, retiring the digest and re-arming', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      seedDigest(tempRoot, 4865, {
        storyId: 4865,
        prNumber: 4865,
        headSha: 'old-sha',
        failingCheck: 'baselines',
        runUrl: 'https://github.com/o/r/actions/runs/1',
        classification: 'baseline',
        logTail: '',
      });
      const blocks = [];
      const reArms = [];
      const code = await runPrWatch(
        watchOpts({
          checks: GREEN_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => 'new-sha',
          reArmAutoMergeFn: async (args) => {
            reArms.push(args);
            return { enabled: true };
          },
          blockDeliveryFn: async (args) => {
            blocks.push(args);
            return { blocked: true, commented: true };
          },
        }),
      );

      assert.equal(code, 0, 'fix-at-source is unobstructed');
      assert.equal(blocks.length, 0, 'nothing is blocked');
      assert.equal(reArms.length, 1, 'auto-merge is re-armed');
      assert.equal(reArms[0].prNumber, 4865);
      assert.equal(
        existsSync(path.join(tempRoot, 'story-4865-ci-digest.json')),
        false,
        'the resolved digest is retired',
      );
      assert.equal(
        existsSync(path.join(tempRoot, 'story-4865-ci-digest.md')),
        false,
      );

      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.rerunGuard.verdict, 'fix-at-source');
      assert.equal(out.rerunGuard.reArmed, true);
    });
  });

  /** Settle a green watch on a merged PR whose red was recorded on `red-sha`. */
  async function settleMerged(tempRoot, headSha) {
    const rec = recorder();
    seedDigest(tempRoot, 4865, {
      headSha: 'red-sha',
      failingCheck: 'baselines',
    });
    const blocks = [];
    const reArms = [];
    const code = await runPrWatch(
      watchOpts({
        checks: GREEN_CHECKS,
        tempRoot,
        storyId: 4865,
        rec,
        ghPrViewFn: () => ({
          status: 0,
          stdout: JSON.stringify({
            state: 'MERGED',
            mergeStateStatus: 'UNKNOWN',
          }),
          stderr: '',
        }),
        headShaFn: () => headSha,
        reArmAutoMergeFn: async (args) => {
          reArms.push(args);
          return { enabled: true };
        },
        blockDeliveryFn: async (args) => {
          blocks.push(args);
          return { blocked: true, commented: true };
        },
      }),
    );
    const guard = JSON.parse(rec.lines.print[0]).rerunGuard;
    return { code, guard, blocks, reArms, info: rec.lines.info.join('\n') };
  }

  it('retires the digest of a merged PR fixed at source, and re-arms nothing', async () => {
    await withTempRoot(async (tempRoot) => {
      const run = await settleMerged(tempRoot, 'new-sha');
      assert.equal(run.code, 0);
      assert.equal(run.guard.verdict, 'fix-at-source');
      assert.equal(run.guard.reArmed, false);
      assert.deepEqual(run.reArms, []);
      assert.deepEqual(run.blocks, []);
      assert.match(
        run.info,
        /NOT re-armed \(the pull request has already merged/,
      );
      assert.equal(
        existsSync(path.join(tempRoot, 'story-4865-ci-digest.json')),
        false,
      );
    });
  });

  it('still blocks a same-SHA re-run green on a PR that has merged', async () => {
    await withTempRoot(async (tempRoot) => {
      const run = await settleMerged(tempRoot, 'red-sha');
      assert.equal(run.code, 1);
      assert.equal(run.guard.verdict, 'rerun');
      assert.deepEqual(run.reArms, []);
      assert.equal(run.blocks.length, 1);
      assert.match(run.blocks[0].body, /the PR has since merged/);
      assert.doesNotMatch(run.blocks[0].body, /nothing merged/);
    });
  });

  it('exits 0 unchanged for a delivery that never went red (no digest)', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      let reArmed = 0;
      const code = await runPrWatch(
        watchOpts({
          checks: GREEN_CHECKS,
          tempRoot,
          storyId: 4865,
          rec,
          headShaFn: () => {
            throw new Error('the head SHA must not be probed with no digest');
          },
          reArmAutoMergeFn: async () => {
            reArmed += 1;
            return { enabled: true };
          },
        }),
      );

      assert.equal(code, 0);
      assert.equal(reArmed, 0, 'a clean green never re-arms');
      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.green, true);
      assert.equal(out.rerunGuard.verdict, 'clean');
    });
  });

  it('leaves the still-running (exit 2) contract untouched', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      const code = await runPrWatch(
        watchOpts({
          checks: {
            status: 8,
            stdout: JSON.stringify([
              { name: 'baselines', state: 'IN_PROGRESS', bucket: 'pending' },
            ]),
            stderr: '',
          },
          tempRoot,
          storyId: 4865,
          rec,
          maxPolls: 1,
          headShaFn: () => {
            throw new Error('a still-running watch must not probe the head');
          },
          disarmAutoMergeFn: () => {
            throw new Error('a still-running watch must not disarm');
          },
        }),
      );

      assert.equal(code, 2);
      const out = JSON.parse(rec.lines.print[0]);
      assert.equal(out.stillRunning, true);
      assert.equal(out.rerunGuard, undefined);
    });
  });
});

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

  it('formatRerunViolation carries the run link and failure signature', () => {
    const body = formatRerunViolation({
      digest: {
        failingCheck: 'test',
        runUrl: 'https://github.com/o/r/actions/runs/9',
        classification: 'test',
        logTail: '\n  AssertionError: expected 1 to equal 2\nmore\n',
      },
      headSha: 'sha',
      prNumber: 12,
      reason: 'green on the SAME head SHA',
    });
    assert.match(body, /runs\/9/);
    assert.match(body, /AssertionError: expected 1 to equal 2/);
    assert.match(body, /file-ci-gap\.js/);
    assert.match(
      body,
      /pre-existing\|capacity\|unreproducible-tier/,
      'the violation names the verdicts that route to a filing',
    );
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

  for (const verdict of ['capacity', 'governance-label']) {
    it(`admits the green, retires the digest and re-arms auto-merge (${verdict})`, async () => {
      await withTempRoot(async (tempRoot) => {
        const rec = recorder();
        seedDigest(tempRoot, 5343, {
          ...ALLOWED,
          rerunAllowance: { ...ALLOWED.rerunAllowance, verdict },
        });
        const blocks = [];
        let reArmed = 0;
        const code = await runPrWatch(
          watchOpts({
            checks: GREEN_CHECKS,
            tempRoot,
            storyId: 5343,
            rec,
            headShaFn: () => 'same-sha',
            reArmAutoMergeFn: async () => {
              reArmed += 1;
              return { enabled: true };
            },
            blockDeliveryFn: async (args) => {
              blocks.push(args);
              return { blocked: true, commented: true };
            },
          }),
        );

        assert.equal(code, 0, 'the admitted rerun is a green exit');
        assert.equal(blocks.length, 0, 'nothing is blocked');
        assert.equal(reArmed, 1);
        // Spending the allowance IS retiring the digest: that is what makes it
        // exactly one rerun rather than an open licence on this head.
        assert.equal(
          existsSync(path.join(tempRoot, 'story-5343-ci-digest.json')),
          false,
        );
        const out = JSON.parse(rec.lines.print[0]);
        assert.equal(out.rerunGuard.verdict, 'rerun-permitted');
      });
    });
  }

  it('still blocks a same-SHA green with no allowance on the digest', async () => {
    await withTempRoot(async (tempRoot) => {
      const rec = recorder();
      seedDigest(tempRoot, 5343, { ...ALLOWED, rerunAllowance: undefined });
      const blocks = [];
      const code = await runPrWatch(
        watchOpts({
          checks: GREEN_CHECKS,
          tempRoot,
          storyId: 5343,
          rec,
          headShaFn: () => 'same-sha',
          blockDeliveryFn: async (args) => {
            blocks.push(args);
            return { blocked: true, commented: true };
          },
        }),
      );
      assert.equal(code, 1);
      assert.equal(blocks.length, 1);
    });
  });
});

describe('blockStoryDelivery — the escalation the red path takes', () => {
  const quiet = () => {
    const errors = [];
    return { errors, logger: { error: (m) => errors.push(m) } };
  };

  it('cannot block without a Story id, and says the exit code is the only stop', async () => {
    const { errors, logger } = quiet();
    const outcome = await blockStoryDelivery({
      storyId: null,
      body: 'x',
      logger,
    });
    assert.deepEqual(outcome, { blocked: false, commented: false });
    assert.match(errors[0], /no Story id/);
  });

  it('reports each failed step rather than throwing', async () => {
    const { errors, logger } = quiet();
    const fail = async () => {
      throw new Error('API 500');
    };
    const provider = {
      getTicket: fail,
      getTicketComments: fail,
      postComment: fail,
      updateComment: fail,
      updateTicket: fail,
    };
    const outcome = await blockStoryDelivery({
      storyId: 5383,
      body: 'x',
      provider,
      logger,
    });
    assert.deepEqual(outcome, { blocked: false, commented: false });
    assert.ok(errors.some((m) => /friction comment/.test(m)));
    assert.ok(errors.some((m) => /flip Story #5383 to blocked/.test(m)));
  });

  it('flips the Story and posts the friction comment when the provider works', async () => {
    const { errors, logger } = quiet();
    const posted = [];
    const updates = [];
    const provider = {
      getTicket: async (id) => ({
        id,
        state: 'open',
        labels: ['agent::closing'],
      }),
      getTicketComments: async () => [],
      postComment: async (id, payload) => {
        posted.push({ id, payload });
        return { id: 1 };
      },
      updateTicket: async (id, patch) => {
        updates.push({ id, patch });
      },
    };
    const outcome = await blockStoryDelivery({
      storyId: 5383,
      body: 'disarm failed',
      provider,
      logger,
    });
    assert.deepEqual(
      outcome,
      { blocked: true, commented: true },
      errors.join(),
    );
    assert.equal(posted[0].id, 5383);
    assert.ok(
      updates.some((u) => u.patch.labels?.add?.includes('agent::blocked')),
    );
  });

  it('degrades when no provider can be resolved, naming a non-Error cause', async () => {
    const { errors, logger } = quiet();
    const outcome = await blockStoryDelivery({
      storyId: 5383,
      body: 'x',
      // An empty config has no `github` block, so the factory refuses.
      config: {},
      logger,
    });
    assert.deepEqual(outcome, { blocked: false, commented: false });
    assert.match(errors[0], /could not resolve the ticketing provider/);

    const thrower = await blockStoryDelivery({
      storyId: 5383,
      body: 'x',
      provider: {
        getTicket: async () => {
          throw 'rate limited';
        },
        getTicketComments: async () => {
          throw 'rate limited';
        },
        postComment: async () => {
          throw 'rate limited';
        },
      },
      logger,
    });
    assert.deepEqual(thrower, { blocked: false, commented: false });
    assert.ok(errors.some((m) => /rate limited/.test(m)));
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

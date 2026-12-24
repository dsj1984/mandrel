import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildReviewDeposit,
  computeReviewDiffDigest,
  depositAsComputedReview,
  probeHeldReviewDiff,
} from '../../../.agents/scripts/lib/orchestration/review-deposit.js';

const SHA = 'a'.repeat(40);
const gitSpawnFn = (_cwd, verb) =>
  verb === 'diff'
    ? { status: 0, stdout: 'diff --git a/x b/x\n+line\n' }
    : { status: 0, stdout: 'f'.repeat(40) };

const digest = computeReviewDiffDigest({
  cwd: '/nowhere',
  baseRef: 'origin/main',
  headRef: SHA,
  gitSpawnFn,
});

function probe(result, older = {}) {
  const held = buildReviewDeposit({
    storyId: 7,
    headSha: SHA,
    baseRef: 'origin/main',
    diffDigest: digest,
    result: { severity: { critical: 0 }, ...result },
  });
  return probeHeldReviewDiff({
    cwd: '/nowhere',
    storyId: 7,
    sha: SHA,
    baseBranch: 'main',
    gitSpawnFn,
    readDepositFn: () => ({ ...held, ...older }),
  }).deposit;
}

describe('probeHeldReviewDiff — which matching deposits are adopted', () => {
  it('never adopts a no-verdict halt, so the reviewer is retried', () => {
    assert.ok(digest);
    assert.equal(
      probe({ halted: true, haltCause: 'no-verdict', degraded: true }),
      null,
    );
  });

  it('adopts a context-reduced (degraded, not halted) deposit', () => {
    assert.equal(probe({ degraded: true }).degraded, true);
  });

  it('adopts a critical halt', () => {
    assert.equal(
      probe({ halted: true, haltCause: 'critical' }).haltCause,
      'critical',
    );
  });
});

describe('probeHeldReviewDiff — diff size and a stale deposit', () => {
  const probeWith = (deposit) =>
    probeHeldReviewDiff({
      cwd: '/nowhere',
      storyId: 7,
      sha: SHA,
      baseBranch: 'main',
      gitSpawnFn,
      readDepositFn: () => deposit,
    });

  it('reports the raw diff length, and no deposit as not stale', () => {
    const held = probeWith(null);
    assert.equal(held.diffChars, 'diff --git a/x b/x\n+line\n'.length);
    assert.equal(held.stale, false);
  });

  it('a deposit for another diff is stale and not adopted', () => {
    const held = probeWith({ diffDigest: 'other' });
    assert.equal(held.stale, true);
    assert.equal(held.deposit, null);
    assert.equal(probeWith({ diffDigest: digest }).stale, false);
  });
});

describe('computeReviewDiffDigest — stub-class content is not identity', () => {
  const digestOf = (stdout) =>
    computeReviewDiffDigest({
      cwd: '/nowhere',
      baseRef: 'origin/main',
      headRef: SHA,
      gitSpawnFn: (_cwd, verb) =>
        verb === 'diff' ? { status: 0, stdout } : { status: 1, stdout: '' },
    });
  const diff = (baseline, lock, src = '+a') =>
    [
      `diff --git a/src/a.js b/src/a.js\n${src}\n`,
      `diff --git a/baselines/crap.json b/baselines/crap.json\n${baseline}\n`,
      `diff --git a/web/yarn.lock b/web/yarn.lock\n${lock}\n`,
    ].join('');

  it('a change to a baseline or a lockfile keeps the digest', () => {
    assert.equal(digestOf(diff('+1', '+x')), digestOf(diff('+2', '+y')));
  });

  it('a change to a reviewed file moves it', () => {
    assert.notEqual(
      digestOf(diff('+1', '+x')),
      digestOf(diff('+1', '+x', '+b')),
    );
  });

  it('adopts a deposit that still carries the retired checker field, and writes none', () => {
    const halt = { halted: true, haltCause: 'critical' };
    const held = probe(halt, { checkerRuns: { 'comment-citations': 'fail' } });
    const { result } = depositAsComputedReview(held);
    assert.equal(result.haltCause, 'critical');
    assert.equal(result.status, 'ok');
    const fresh = probe({ checkerRuns: { 'comment-citations': 'pass' } });
    assert.equal('checkerRuns' in fresh, false);
  });
});

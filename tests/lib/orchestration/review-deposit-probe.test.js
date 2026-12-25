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

describe('probeHeldReviewDiff — the acceptance items a deposit judged', () => {
  const [OLD, NEW, KEPT] = ['old wording', 'new wording', 'kept'];
  const allMet = { total: 2, met: 2, unmet: 0, unjudged: 0 };
  const heldFor = (result) =>
    JSON.parse(
      JSON.stringify(
        buildReviewDeposit({
          storyId: 7,
          headSha: SHA,
          baseRef: 'origin/main',
          diffDigest: digest,
          result: { severity: { critical: 0 }, acceptance: allMet, ...result },
        }),
      ),
    );
  const adopts = (result, acceptanceItems) =>
    probeHeldReviewDiff({
      cwd: '/nowhere',
      storyId: 7,
      sha: SHA,
      baseBranch: 'main',
      gitSpawnFn,
      acceptanceItems,
      readDepositFn: () => heldFor(result),
    }).deposit !== null;

  it('adopts it for the same items, in any order', () => {
    const result = { acceptanceItems: [OLD, KEPT] };
    assert.equal(adopts(result, [OLD, KEPT]), true);
    assert.equal(adopts(result, [KEPT, OLD]), true);
    assert.equal(adopts({ acceptanceItems: [] }, []), true);
  });

  it('refuses it once an item is reworded, added or removed', () => {
    const result = { acceptanceItems: [OLD, KEPT] };
    for (const items of [[NEW, KEPT], [OLD, KEPT, NEW], [KEPT], []]) {
      assert.equal(adopts(result, items), false, JSON.stringify(items));
    }
  });

  it('refuses one that judged an unreadable body once the items are known', () => {
    assert.equal(adopts({ acceptanceItems: null }, [KEPT]), false);
  });

  it('adopts one written before the items were recorded, whatever they are now', () => {
    assert.equal('acceptanceItems' in heldFor({}), false);
    assert.equal(adopts({}, [NEW]), true);
  });

  it('adopts on the digest alone when the current items cannot be read', () => {
    for (const items of [null, undefined]) {
      assert.equal(adopts({ acceptanceItems: [OLD] }, items), true);
    }
  });

  describe('a CRITICAL on an item the Story no longer has', () => {
    const carried = (over = {}) => ({
      acceptanceItems: [NEW, KEPT],
      acceptance: { total: 2, met: 1, unmet: 0, unjudged: 1 },
      halted: true,
      haltCause: 'critical',
      findings: [
        {
          severity: 'critical',
          category: 'acceptance',
          provider: 'acceptance-check',
          title: `Acceptance criterion not met: ${OLD}`,
        },
      ],
      ...over,
    });

    it('is judged again when the held review left a current item unjudged', () => {
      assert.equal(adopts(carried(), [NEW, KEPT]), false);
      assert.equal(adopts(carried({ acceptance: null }), [NEW, KEPT]), false);
    });

    it('is reused when every item was judged, or there is none to judge', () => {
      assert.equal(adopts(carried({ acceptance: allMet }), [NEW, KEPT]), true);
      assert.equal(adopts(carried({ acceptanceItems: [] }), []), true);
    });

    it('leaves a review with only a gap, or a CRITICAL on a current item, reusable', () => {
      assert.equal(adopts(carried({ findings: [] }), [NEW, KEPT]), true);
      const both = { acceptanceItems: [OLD, KEPT] };
      assert.equal(adopts(carried(both), [OLD, KEPT]), true);
    });
  });
});

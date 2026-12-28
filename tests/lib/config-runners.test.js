import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_DECOMPOSER,
  getRunners,
} from '../../.agents/scripts/lib/config/runners.js';

describe('getRunners', () => {
  it('returns defaulted shape for null/undefined/empty config', () => {
    for (const input of [null, undefined, {}, { delivery: {} }]) {
      const r = getRunners(input);
      assert.equal(r.deliverRunner.concurrencyCap, 3);
      assert.equal(r.deliverRunner.cloudConcurrencyCap, 8);
      // The footprint guard defaults to enforce and stays there: it encodes
      // delivery-time-only knowledge no depends_on edge carries.
      assert.equal(r.deliverRunner.footprintGuard, 'enforce');
      assert.equal(r.decomposer, DEFAULT_DECOMPOSER);
      assert.equal(r.storyMergeRetry, undefined);
      assert.equal(r.epicAudit, undefined);
    }
  });

  it('reads delivery.deliverRunner from the post-reshape config', () => {
    const config = {
      delivery: {
        deliverRunner: { concurrencyCap: 5 },
      },
    };
    const r = getRunners(config);
    assert.deepEqual(r.deliverRunner, {
      concurrencyCap: 5,
      cloudConcurrencyCap: 8,
      footprintGuard: 'enforce',
    });
  });

  it('reads an operator-set footprintGuard, leaving the cap defaulted', () => {
    const r = getRunners({
      delivery: { deliverRunner: { footprintGuard: 'advisory' } },
    });
    assert.deepEqual(r.deliverRunner, {
      concurrencyCap: 3,
      cloudConcurrencyCap: 8,
      footprintGuard: 'advisory',
    });
  });

  it('reads the cloud cap apart from the local one', () => {
    const r = getRunners({
      delivery: { deliverRunner: { cloudConcurrencyCap: 12 } },
    });
    assert.equal(r.deliverRunner.cloudConcurrencyCap, 12);
    assert.equal(r.deliverRunner.concurrencyCap, 3);
  });

  it('keeps the returned shape closed over the framework defaults', () => {
    // A key the framework does not define must not reach a consumer through
    // here, so a stray entry degrades to the defaults rather than to an
    // undefined a caller would read as configuration.
    const r = getRunners({
      delivery: { deliverRunner: { concurrencyCap: 4, nope: true } },
    });
    assert.deepEqual(r.deliverRunner, {
      concurrencyCap: 4,
      cloudConcurrencyCap: 8,
      footprintGuard: 'enforce',
    });
  });

  it('ignores legacy orchestration.runners.deliverRunner (hard cutover)', () => {
    const config = {
      orchestration: {
        runners: {
          deliverRunner: { concurrencyCap: 2 },
        },
      },
    };
    const r = getRunners(config);
    assert.equal(r.deliverRunner.concurrencyCap, 3);
  });

  it('exposes the hardcoded decomposer concurrency cap', () => {
    const r = getRunners({});
    assert.equal(r.decomposer.concurrencyCap, 3);
  });

  it('exposes no codeReview accessor: autoFixSeverity had no reader', () => {
    const r = getRunners({
      delivery: { codeReview: { autoFixSeverity: 'high' } },
    });
    assert.deepEqual(Object.keys(r).sort(), ['decomposer', 'deliverRunner']);
  });
});

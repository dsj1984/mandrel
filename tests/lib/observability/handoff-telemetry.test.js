/**
 * the story-handoff record: closed cause set, retry vs trace by
 * status, no file path in details, an attempt counter read from the stream,
 * and a best-effort emitter.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  emitHandoffRecord,
  handoffCause,
  isHandoffRecord,
  nextHandoffAttempt,
} from '../../../.agents/scripts/lib/observability/handoff-telemetry.js';
import { validateSignal } from '../../../.agents/scripts/lib/observability/signal-validator.js';
import { appendSignal } from '../../../.agents/scripts/lib/observability/signals-writer.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const STORY = 5970;

/** The record the emitter would append, captured from its writer. */
async function buildHandoffRecord({ storyId, envelope }) {
  let signal;
  await emitHandoffRecord({
    storyId,
    envelope,
    writeFn: (args) => {
      signal = args.signal;
      return true;
    },
  });
  return signal;
}
let tempRoot;
let config;
beforeEach(() => {
  tempRoot = makeTempDir('handoff-telemetry-');
  config = { project: { paths: { tempRoot } } };
});
afterEach(() => rmSync(tempRoot, { recursive: true, force: true }));

const refused = {
  status: 'fix-required',
  failedStep: 'preflight',
  cause: 'ratchet',
  attempt: 1,
  depositor: 'test',
  headSha: 'a'.repeat(40),
  evidencePath: '/tmp/x/preflight.log',
  steps: [
    { name: 'base-merge', durationMs: 4 },
    {
      name: 'preflight',
      durationMs: 9,
      check: 'dead-exports',
      evidencePath: '/tmp/x/preflight.log',
    },
  ],
};

describe('handoff-telemetry', async () => {
  it('repeats a carry rule and its carried keys, never its commit or a path', async () => {
    const record = await buildHandoffRecord({
      storyId: STORY,
      envelope: {
        ...refused,
        carry: {
          reason: 'baselines-only',
          from: 'b'.repeat(40),
          carried: ['typecheck', 'lint'],
        },
      },
    });
    assert.equal(validateSignal(record).valid, true);
    assert.deepEqual(record.details.carry, {
      reason: 'baselines-only',
      carried: ['typecheck', 'lint'],
    });
    assert.doesNotMatch(JSON.stringify(record.details), /b{40}|\/tmp/);
    const plain = await buildHandoffRecord({
      storyId: STORY,
      envelope: refused,
    });
    assert.equal(Object.hasOwn(plain.details, 'carry'), false);
  });

  it('normalizes an unknown or missing cause to other', () => {
    assert.equal(handoffCause('push-hook'), 'push-hook');
    assert.equal(handoffCause('light-scope'), 'light-scope');
    assert.equal(handoffCause('host-resources'), 'other');
    assert.equal(handoffCause(undefined), 'other');
  });

  it('builds a schema-valid retry for a refused run, carrying the check and no path', async () => {
    const record = await buildHandoffRecord({
      storyId: STORY,
      envelope: refused,
    });
    assert.equal(validateSignal(record).valid, true);
    assert.equal(record.kind, 'retry');
    assert.equal(Object.hasOwn(record, 'taskId'), false);
    assert.equal(isHandoffRecord(record), true);
    assert.deepEqual(record.details, {
      status: 'fix-required',
      failedStep: 'preflight',
      cause: 'ratchet',
      check: 'dead-exports',
      attempt: 1,
      stepDurationsMs: { 'base-merge': 4, preflight: 9 },
      depositor: 'test',
      headSha: 'a'.repeat(40),
    });
  });

  it('carries the review cap counters on a stop the review settled', async () => {
    const reviewRound = { round: 3, cap: 2, persistent: 1, ceiling: 4 };
    const record = await buildHandoffRecord({
      storyId: STORY,
      envelope: {
        ...refused,
        failedStep: 'review',
        cause: 'review-critical',
        reviewRound,
      },
    });
    assert.equal(validateSignal(record).valid, true);
    assert.deepEqual(record.details.reviewRound, reviewRound);
  });

  it('builds a trace for a ready run with only the numeric timing fields', async () => {
    const record = await buildHandoffRecord({
      storyId: STORY,
      envelope: {
        status: 'ready',
        attempt: 3,
        steps: [],
        suiteTimings: { lockWaitMs: 1, hostWaitMs: null, testRunMs: 5 },
        lockWait: { waitedSeconds: 2, expired: false, holder: { pid: 1 } },
        reviewMs: 40,
      },
    });
    assert.equal(record.kind, 'trace');
    assert.equal(validateSignal(record).valid, true);
    assert.deepEqual(record.details.suiteTimings, {
      lockWaitMs: 1,
      hostWaitMs: null,
      testRunMs: 5,
    });
    assert.deepEqual(record.details.lockWait, {
      waitedSeconds: 2,
      expired: false,
    });
    assert.equal(record.details.reviewMs, 40);
  });

  it('marks a run whose review started beside preflight', async () => {
    const early = await buildHandoffRecord({
      storyId: STORY,
      envelope: {
        ...refused,
        steps: [...refused.steps, { name: 'review', early: true }],
      },
    });
    assert.equal(validateSignal(early).valid, true);
    assert.equal(early.details.reviewEarly, true);
    const plain = await buildHandoffRecord({
      storyId: STORY,
      envelope: { ...refused, steps: [...refused.steps, { name: 'review' }] },
    });
    assert.equal(Object.hasOwn(plain.details, 'reviewEarly'), false);
  });

  it('counts only story-handoff records toward the next attempt', async () => {
    assert.equal(await nextHandoffAttempt({ storyId: STORY, config }), 1);
    await emitHandoffRecord({ storyId: STORY, envelope: refused, config });
    await appendSignal({
      epicId: null,
      storyId: STORY,
      config,
      signal: {
        kind: 'retry',
        ts: new Date().toISOString(),
        epicId: null,
        phase: 'close',
        emitter: { tool: 'single-story-close' },
        details: { cause: 'ci-red' },
      },
    });
    assert.equal(await nextHandoffAttempt({ storyId: STORY, config }), 2);
  });

  it('a throwing reader yields a null attempt; a throwing writer returns false', async () => {
    const boom = async () => {
      throw new Error('boom');
    };
    assert.equal(
      await nextHandoffAttempt({ storyId: STORY, config, readFn: boom }),
      null,
    );
    const warnings = [];
    const ok = await emitHandoffRecord({
      storyId: STORY,
      envelope: refused,
      config,
      writeFn: boom,
      warn: (m) => warnings.push(m),
    });
    assert.equal(ok, false);
    assert.match(warnings[0], /boom/);
  });
});

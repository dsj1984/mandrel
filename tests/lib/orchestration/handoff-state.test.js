import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  handoffStatePath,
  readCloseDeferral,
  readCreditTimings,
  readReadyHandoff,
  recordCloseDeferral,
} from '../../../.agents/scripts/lib/orchestration/handoff-state.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

/** Close reads the credited run's figures from handoff state. */
describe('handoff-state — readCreditTimings', () => {
  let tempRoot;
  const config = () => ({ project: { paths: { tempRoot } } });
  const spawn = { lockWaitMs: 10, hostWaitMs: null, testRunMs: 20 };
  const write = (state) => {
    const dir = path.join(tempRoot, 'orchestration');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(handoffStatePath(dir, 7), JSON.stringify({ state }));
  };

  beforeEach(() => {
    tempRoot = makeTempDir('handoff-state-');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('returns the timings keyed to the current credit head', () => {
    const creditTimings = {
      head: 'h1',
      lockWait: null,
      suiteTimings: spawn,
      spawns: [spawn],
    };
    write({ creditHead: 'h1', creditTimings });
    assert.deepEqual(readCreditTimings(7, config()), creditTimings);
  });

  it('is null when absent, corrupt, keyed to a stale head or suite-less', () => {
    assert.equal(readCreditTimings(7, config()), null, 'absent');
    write({
      creditHead: 'h2',
      creditTimings: { head: 'h1', suiteTimings: spawn, spawns: [spawn] },
    });
    assert.equal(readCreditTimings(7, config()), null, 'stale head');
    write({
      creditHead: 'h1',
      creditTimings: { head: 'h1', suiteTimings: null, spawns: [] },
    });
    assert.equal(readCreditTimings(7, config()), null, 'no suite ran');
    fs.writeFileSync(
      handoffStatePath(path.join(tempRoot, 'orchestration'), 7),
      '{',
    );
    assert.equal(readCreditTimings(7, config()), null, 'corrupt');
  });

  // The lint carry-forward and post-capture keys share the file.
  it('reads the credit beside the lint credit and post-capture head', () => {
    const creditTimings = { head: 'h1', suiteTimings: spawn, spawns: [spawn] };
    write({
      creditHead: 'h1',
      creditTimings,
      lintCredit: { head: 'h1', configHash: 'sha256:x' },
      postCaptureHead: 'h1',
    });
    assert.deepEqual(readCreditTimings(7, config()), creditTimings);
  });
});

/** Whether close may leave a base merge to CI is read from the same file. */
describe('handoff-state — what covers a commit', () => {
  let tempRoot;
  const config = () => ({ project: { paths: { tempRoot } } });
  const file = () => handoffStatePath(path.join(tempRoot, 'orchestration'), 7);
  const write = (record) => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(record));
  };

  beforeEach(() => {
    tempRoot = makeTempDir('handoff-cover-');
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('a ready handoff covers its own head only', () => {
    assert.equal(readReadyHandoff(7, config(), 'h1'), null, 'no handoff ran');
    write(null);
    assert.equal(readReadyHandoff(7, config(), 'h1'), null, 'an empty record');
    write({ state: {}, envelope: { status: 'ready', headSha: 'h1' } });
    assert.deepEqual(readReadyHandoff(7, config(), 'h1'), {
      coverageReason: null,
    });
    assert.equal(readReadyHandoff(7, config(), 'h2'), null);
    assert.equal(readReadyHandoff(7, config(), null), null);
    for (const status of ['fix-required', 'blocked']) {
      write({ state: {}, envelope: { status, headSha: 'h1' } });
      assert.equal(readReadyHandoff(7, config(), 'h1'), null, status);
    }
  });

  it('carries why that handoff left coverage to CI', () => {
    const coverage = { status: 'deferred', reason: 'suite-of-record-ci' };
    write({ envelope: { status: 'ready', headSha: 'h1', coverage } });
    assert.deepEqual(readReadyHandoff(7, config(), 'h1'), {
      coverageReason: 'suite-of-record-ci',
    });
  });

  it('records a deferral beside the handoff state, the newest winning', () => {
    const envelope = { status: 'ready', headSha: 'h1' };
    write({ state: { creditHead: 'h1' }, envelope });
    const deferral = (head) => ({
      head,
      ciChecks: ['ci'],
      coverageReason: null,
    });
    recordCloseDeferral(7, config(), deferral('m1'));
    assert.deepEqual(readCloseDeferral(7, config(), 'm1'), deferral('m1'));
    assert.ok(readReadyHandoff(7, config(), 'h1'), 'the handoff stays read');
    recordCloseDeferral(7, config(), deferral('m2'));
    assert.equal(readCloseDeferral(7, config(), 'm1'), null);
    assert.equal(readCloseDeferral(7, config(), null), null);
    const { state } = JSON.parse(fs.readFileSync(file(), 'utf8'));
    assert.deepEqual(state, { creditHead: 'h1' });
  });
});

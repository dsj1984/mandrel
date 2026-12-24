import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  checkedIdentity,
  handoffStatePath,
  readCloseDeferral,
  readCreditTimings,
  readHandoffRecord,
  readReadyHandoff,
  recordCloseDeferral,
  writeHandoffRecord,
} from '../../../.agents/scripts/lib/orchestration/handoff-state.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const STORY = 7;
let tempRoot;
const config = (overrides = {}) => ({
  project: { paths: { tempRoot }, commands: { lint: 'npm run lint' } },
  delivery: {},
  ...overrides,
});
const file = () =>
  handoffStatePath(path.join(tempRoot, 'orchestration'), STORY);
const write = (record) => {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  writeHandoffRecord(file(), record);
};

/** A git whose commit `ref` holds the tree of that name. */
const git = (_cwd, _verb, _flag, ref) => ({
  status: 0,
  stdout: `040000 tree ${ref}\tsrc`,
});
const identity = (ref, overrides = {}) =>
  checkedIdentity({
    cwd: '/work',
    ref,
    baseBranch: 'main',
    config: config(),
    git,
    ...overrides,
  });

beforeEach(() => {
  tempRoot = makeTempDir('handoff-state-');
});
afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('handoff-state — readCreditTimings', () => {
  const spawn = { lockWaitMs: 10, hostWaitMs: null, testRunMs: 20 };
  const credited = (credit) => ({
    state: { results: { 'coverage-capture': credit } },
    envelope: { depositor: 'coverage-capture' },
  });

  it("returns the credited run's figures", () => {
    const credit = { lockWait: null, suiteTimings: spawn, spawns: [spawn] };
    write(credited(credit));
    assert.deepEqual(readCreditTimings(STORY, config()), credit);
  });

  it('is null when absent, corrupt, another version’s or suite-less', () => {
    assert.equal(readCreditTimings(STORY, config()), null, 'absent');
    write(credited({ suiteTimings: null, spawns: [] }));
    assert.equal(readCreditTimings(STORY, config()), null, 'no suite ran');
    const record = credited({ suiteTimings: spawn, spawns: [spawn] });
    fs.writeFileSync(file(), JSON.stringify(record));
    assert.equal(readCreditTimings(STORY, config()), null, 'no version');
    fs.writeFileSync(file(), '{');
    assert.equal(readCreditTimings(STORY, config()), null, 'corrupt');
  });
});

describe('handoff-state — readHandoffRecord', () => {
  it('reports a corrupt file and only that', () => {
    const errors = [];
    const read = () =>
      readHandoffRecord(file(), { onCorrupt: (err) => errors.push(err) });
    assert.deepEqual(read(), {});
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), 'null');
    assert.deepEqual(read(), {});
    assert.equal(errors.length, 0);
    fs.writeFileSync(file(), '{"state":');
    assert.deepEqual(read(), {});
    assert.equal(errors.length, 1);
  });
});

describe('handoff-state — what a ready handoff vouches for', () => {
  const ready = (checked, extra = {}) => ({
    checked,
    state: { results: {} },
    envelope: { status: 'ready', gates: { lint: 'passed' }, ...extra },
  });
  const vouched = { gates: { lint: 'passed' }, coverageReason: null };

  it('its own content, whatever the commit, and nothing else', () => {
    const at = identity('tree-1');
    assert.equal(readReadyHandoff(STORY, config(), at), null, 'no handoff');
    write(ready(at));
    assert.deepEqual(readReadyHandoff(STORY, config(), at), vouched);
    assert.equal(readReadyHandoff(STORY, config(), identity('tree-2')), null);
    assert.equal(readReadyHandoff(STORY, config(), null), null, 'unreadable');
    for (const status of ['fix-required', 'blocked']) {
      write(ready(at, { status }));
      assert.equal(readReadyHandoff(STORY, config(), at), null, status);
    }
  });

  it('one base branch and one set of commands and gate settings', () => {
    write(ready(identity('tree-1')));
    const other = (overrides) =>
      readReadyHandoff(STORY, config(), identity('tree-1', overrides));
    assert.equal(other({ baseBranch: 'release' }), null);
    const paths = { tempRoot };
    for (const changed of [
      { project: { paths, commands: { lint: 'npm run lint:strict' } } },
      { delivery: { quality: { gates: { crap: { enabled: false } } } } },
      { delivery: { handoff: { postSeatChecks: [{ cmd: 'x', args: [] }] } } },
    ]) {
      assert.equal(other({ config: config(changed) }), null);
    }
    const unrelated = { delivery: { ci: { autoMerge: 'strict' } } };
    assert.deepEqual(other({ config: config(unrelated) }), vouched);
  });

  it('nothing in a file an older version wrote', () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const envelope = { status: 'ready', headSha: 'h1' };
    fs.writeFileSync(
      file(),
      JSON.stringify({ state: { creditHead: 'h1' }, envelope }),
    );
    assert.equal(readReadyHandoff(STORY, config(), identity('tree-1')), null);
  });

  it('carries why that handoff left coverage to CI', () => {
    const coverage = { status: 'deferred', reason: 'suite-of-record-ci' };
    write(ready(identity('tree-1'), { coverage }));
    const read = readReadyHandoff(STORY, config(), identity('tree-1'));
    assert.equal(read.coverageReason, 'suite-of-record-ci');
  });

  it('records a deferral beside the handoff state, the newest winning', () => {
    write(ready(identity('tree-1')));
    const deferral = {
      gates: { lint: 'passed' },
      ciChecks: ['ci'],
      coverageReason: null,
    };
    const read = (ref) => readCloseDeferral(STORY, config(), identity(ref));
    recordCloseDeferral(STORY, config(), identity('merge-1'), deferral);
    assert.deepEqual(read('merge-1').ciChecks, ['ci']);
    assert.deepEqual(
      readReadyHandoff(STORY, config(), identity('tree-1')),
      vouched,
      'the handoff stays read',
    );
    recordCloseDeferral(STORY, config(), identity('merge-2'), deferral);
    assert.equal(read('merge-1'), null);
    assert.ok(read('merge-2'));
    assert.equal(readCloseDeferral(STORY, config(), null), null);
  });
});

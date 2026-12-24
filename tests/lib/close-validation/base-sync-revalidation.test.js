/**
 * The one rule for a base merge on a checked branch: a clean one is left to the
 * base's required checks when a `ready` handoff or an earlier deferral covers
 * the content merged into. Real handoff-state files, a fake `gh.api`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  decideRevalidation,
  rememberDeferral,
  takeoverChecks,
} from '../../../.agents/scripts/lib/close-validation/base-sync-revalidation.js';
import { GhNotFoundError } from '../../../.agents/scripts/lib/gh-exec.js';
import { Logger } from '../../../.agents/scripts/lib/Logger.js';
import {
  checkedIdentity,
  handoffStatePath,
  readCloseDeferral,
  writeHandoffRecord,
} from '../../../.agents/scripts/lib/orchestration/handoff-state.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

const STORY = 6476;
const READY = 'a'.repeat(40);
const MERGED = 'b'.repeat(40);
const MERGED_AGAIN = 'c'.repeat(40);

const MERGE = {
  kind: 'merge-commit',
  changedPaths: ['src/a.js'],
  creditedCommit: READY,
  resolvedBaselineFiles: [],
};
const NO_MERGE = {
  kind: 'noop-already-current',
  changedPaths: [],
  creditedCommit: null,
  resolvedBaselineFiles: [],
};

let tempRoot;
const config = () => ({ project: { paths: { tempRoot } } });
const stateFile = () =>
  handoffStatePath(path.join(tempRoot, 'orchestration'), STORY);

beforeEach(() => {
  tempRoot = makeTempDir('base-sync-revalidation-');
});
afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** A git whose HEAD is `head`; each commit's tree is its own. */
const headAt = (head) => (_cwd, _verb, _flag, ref) => ({
  status: 0,
  stdout: `040000 tree ${ref === 'HEAD' ? head : ref}\tsrc`,
  stderr: '',
});
const identity = (ref) =>
  checkedIdentity({
    cwd: '/repo',
    ref,
    baseBranch: 'main',
    config: config(),
    git: headAt(MERGED),
  });
const GATES = { lint: 'passed', 'coverage-capture': 'passed' };

/** The last handoff ended `status` over the content of `at`. */
function handoffEnded({ status, at = READY, ...envelope }) {
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
  writeHandoffRecord(stateFile(), {
    checked: identity(at),
    state: { results: {} },
    envelope: { status, gates: GATES, ...envelope },
  });
}

/** A `gh` whose base requires `contexts` by ruleset; classic protection is absent. */
function fakeGh(contexts) {
  const reads = [];
  const api = async ({ endpoint }) => {
    reads.push(endpoint);
    if (endpoint.includes('/protection/')) throw new GhNotFoundError('404');
    if (contexts instanceof Error) throw contexts;
    const required_status_checks = contexts.map((context) => ({ context }));
    const rule = {
      type: 'required_status_checks',
      parameters: { required_status_checks },
    };
    return { stdout: JSON.stringify([rule]) };
  };
  return { api, reads };
}

const NEVER_GH = {
  api: async ({ endpoint }) => {
    throw new Error(`GitHub must not be read: ${endpoint}`);
  },
};

const decide = (overrides = {}) =>
  decideRevalidation({
    baseSync: MERGE,
    storyId: STORY,
    config: config(),
    baseBranch: 'main',
    cwd: '/repo/.worktrees/story-6476',
    gh: fakeGh(['ci / test', 'audit']),
    gitSpawn: headAt(MERGED),
    ...overrides,
  });

describe('decideRevalidation — a clean merge left to CI', () => {
  it('defers over a ready handoff, naming the required checks', async () => {
    handoffEnded({ status: 'ready' });
    assert.deepEqual(await decide(), {
      applied: 'deferred-to-ci',
      reason: 'conflict-free-merge',
      ciChecks: ['audit', 'ci / test'],
      gates: GATES,
      coverageReason: null,
    });
  });

  it('a fast-forward is a clean merge too', async () => {
    handoffEnded({ status: 'ready' });
    const out = await decide({ baseSync: { ...MERGE, kind: 'fast-forward' } });
    assert.equal(out.applied, 'deferred-to-ci');
  });

  it('run again at the deferred commit, it defers without reading GitHub', async () => {
    handoffEnded({ status: 'ready' });
    await decide();
    for (const baseSync of [NO_MERGE, null, { ...NO_MERGE, kind: 'skipped' }]) {
      assert.deepEqual(await decide({ baseSync, gh: NEVER_GH }), {
        applied: 'deferred-to-ci',
        reason: 'already-deferred',
        ciChecks: ['audit', 'ci / test'],
        gates: GATES,
        coverageReason: null,
      });
    }
  });

  it('defers a second merge on top of a deferred commit, and remembers it', async () => {
    handoffEnded({ status: 'ready' });
    await decide();
    const second = await decide({
      baseSync: { ...MERGE, creditedCommit: MERGED },
      gitSpawn: headAt(MERGED_AGAIN),
    });
    assert.equal(second.reason, 'conflict-free-merge');
    const again = await decide({
      baseSync: NO_MERGE,
      gitSpawn: headAt(MERGED_AGAIN),
    });
    assert.equal(again.reason, 'already-deferred');
  });

  it("keeps the handoff's own coverage deferral reason, across a re-run", async () => {
    const coverage = { status: 'deferred', reason: 'over-budget' };
    handoffEnded({ status: 'ready', coverage });
    assert.equal((await decide()).coverageReason, 'over-budget');
    const again = await decide({ baseSync: NO_MERGE });
    assert.equal(again.coverageReason, 'over-budget');
  });

  it('still defers when the merge cannot be recorded', async (t) => {
    const warn = t.mock.method(Logger, 'warn', () => {});
    handoffEnded({ status: 'ready' });
    /** Reads the credited commit, and answers `then` for HEAD. */
    const headAnswers = (then) => (cwd, verb, flag, ref) =>
      ref === 'HEAD' ? then() : headAt(MERGED)(cwd, verb, flag, ref);
    const unreadable = await decide({
      gitSpawn: headAnswers(() => ({ status: 128 })),
    });
    assert.equal(unreadable.applied, 'deferred-to-ci');
    assert.equal(readCloseDeferral(STORY, config(), identity(MERGED)), null);
    assert.equal(warn.mock.callCount(), 0);
    t.mock.method(fs, 'renameSync', () => {
      throw new Error('disk exploded');
    });
    const threw = await decide();
    assert.equal(threw.applied, 'deferred-to-ci');
    assert.match(warn.mock.calls[0].arguments[0], /disk exploded/);
  });
});

describe('decideRevalidation — the merge is checked again, and says why', () => {
  it('close chose baseline rows after a conflict', async () => {
    handoffEnded({ status: 'ready' });
    const resolvedBaselineFiles = ['baselines/crap.json'];
    const out = await decide({
      baseSync: { ...MERGE, resolvedBaselineFiles },
      gh: NEVER_GH,
    });
    assert.deepEqual(out, {
      applied: 'full',
      reason: 'conflict-resolved',
      detail: 'baselines/crap.json',
      ciChecks: [],
    });
  });

  for (const [label, envelope] of [
    ['no handoff at all', null],
    ['a handoff that asked for a fix', { status: 'fix-required' }],
    ['a handoff ready over other content', { status: 'ready', at: MERGED }],
  ]) {
    it(`${label} covers nothing, and GitHub is not read`, async () => {
      if (envelope) handoffEnded(envelope);
      const out = await decide({ gh: NEVER_GH });
      assert.equal(out.applied, 'full');
      assert.equal(out.reason, 'no-ready-handoff');
    });
  }

  it('an unread commit merged into covers nothing', async () => {
    handoffEnded({ status: 'ready' });
    const baseSync = { ...MERGE, creditedCommit: null };
    assert.equal((await decide({ baseSync })).reason, 'no-ready-handoff');
  });

  it('the base requires no check', async () => {
    handoffEnded({ status: 'ready' });
    const gh = fakeGh([]);
    assert.equal((await decide({ gh })).reason, 'no-required-checks');
    assert.equal(gh.reads.length, 2, 'rulesets and classic protection');
    assert.equal(readCloseDeferral(STORY, config(), identity(MERGED)), null);
  });

  it('the required checks cannot be read', async () => {
    handoffEnded({ status: 'ready' });
    const out = await decide({ gh: fakeGh(new Error('HTTP 502')) });
    assert.equal(out.applied, 'full');
    assert.equal(out.reason, 'required-checks-unreadable');
    assert.match(out.detail, /HTTP 502/);
  });

  it('content no close deferred, with nothing merged, is not its business', async () => {
    handoffEnded({ status: 'ready' });
    assert.equal(await decide({ baseSync: NO_MERGE, gh: NEVER_GH }), null);
  });

  it('a handoff run after the deferral replaces it', async () => {
    handoffEnded({ status: 'ready' });
    await decide();
    handoffEnded({ status: 'fix-required', at: MERGED });
    assert.equal(await decide({ baseSync: NO_MERGE }), null);
  });
});

describe("the merge wait's own base merge", () => {
  const read = (sync, gh = fakeGh(['ci'])) =>
    takeoverChecks({ sync, baseBranch: 'main', gh });

  it('names the required checks only for a clean merge', async () => {
    assert.deepEqual(await read({ kind: 'merge-commit' }), ['ci']);
    assert.deepEqual(await read(NO_MERGE, NEVER_GH), []);
    const chosen = { ...MERGE, resolvedBaselineFiles: ['baselines/crap.json'] };
    assert.deepEqual(await read(chosen, NEVER_GH), []);
    assert.deepEqual(await read(MERGE, NEVER_GH), [], 'unreadable is none');
  });

  it('remembers the merge only over covered content', () => {
    const remember = (mergedInto) =>
      rememberDeferral({
        storyId: STORY,
        config: config(),
        baseBranch: 'main',
        cwd: '/repo',
        mergedInto,
        ciChecks: ['ci'],
        gitSpawn: headAt(MERGED),
      });
    handoffEnded({ status: 'ready' });
    remember(MERGED_AGAIN);
    assert.equal(readCloseDeferral(STORY, config(), identity(MERGED)), null);
    remember(READY);
    assert.deepEqual(readCloseDeferral(STORY, config(), identity(MERGED)), {
      checked: identity(MERGED),
      gates: GATES,
      ciChecks: ['ci'],
      coverageReason: null,
    });
  });
});

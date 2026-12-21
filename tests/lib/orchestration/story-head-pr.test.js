/**
 * Which PR landed `story-<id>`? A re-delivered Story reuses its branch, so a
 * MERGED row counts only when the merged head contains every surviving tip.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { resolveStoryHeadPr } from '../../../.agents/scripts/lib/orchestration/story-head-pr.js';

const URL = 'https://github.com/o/r/pull/';
const MERGED = {
  url: `${URL}7`,
  state: 'MERGED',
  mergedAt: 'x',
  headRefOid: 'H1',
};

/** `ancestors` lists tips the merged head contains; `missing` unknown objects. */
function gitStub({ local, remote, ancestors = [], missing = [] }) {
  const calls = [];
  const absent = new Set(missing);
  const fn = (_cwd, ...args) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === 'show-ref') {
      return local === undefined
        ? { status: 1 }
        : { status: 0, stdout: `${local} refs/heads/story-1\n` };
    }
    if (cmd === 'ls-remote') {
      if (remote === undefined) return { status: 2 };
      if (remote === 'unreachable') return { status: 128 };
      return { status: 0, stdout: `${remote}\trefs/heads/story-1\n` };
    }
    if (cmd === 'fetch') {
      if (args.at(-1) === 'refs/pull/7/head') absent.delete('H1');
      return { status: 0 };
    }
    if (cmd === 'rev-parse') {
      return { status: absent.has(args.at(-1).split('^')[0]) ? 1 : 0 };
    }
    if (cmd === 'merge-base') {
      return { status: ancestors.includes(args[2]) ? 0 : 1 };
    }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  return { fn, calls };
}

function resolve(rows, git = {}) {
  const stub = gitStub(git);
  return resolveStoryHeadPr({
    gh: { pr: { list: async () => rows } },
    storyBranch: 'story-1',
    cwd: '/repo',
    gitSpawnFn: stub.fn,
  }).then((head) => ({ ...head, calls: stub.calls }));
}

describe('resolveStoryHeadPr — which row wins', () => {
  it('answers none for no rows, and for rows naming no PR', async () => {
    assert.equal((await resolve([])).kind, 'none');
    assert.equal((await resolve(undefined)).kind, 'none');
    assert.equal((await resolve([{ url: '' }])).kind, 'none');
  });

  it('prefers an OPEN PR and reads no branch tip for it', async () => {
    const head = await resolve([MERGED, { url: `${URL}8`, state: 'OPEN' }]);
    assert.equal(head.kind, 'open');
    assert.equal(head.number, 8);
    assert.deepEqual(head.calls, []);
  });

  it('reads a row with no state as open, since guessing "no PR" duplicates', async () => {
    assert.equal((await resolve([{ url: `${URL}8` }])).kind, 'open');
  });

  it('reports a CLOSED-only head as closed', async () => {
    const head = await resolve([{ url: `${URL}6`, state: 'CLOSED' }]);
    assert.equal(head.kind, 'closed');
    assert.equal(head.number, 6);
  });

  it('takes the newest of two merged PRs', async () => {
    const head = await resolve([
      { ...MERGED, url: `${URL}9`, headRefOid: 'H2' },
      MERGED,
    ]);
    assert.equal(head.number, 9);
  });
});

describe('resolveStoryHeadPr — did the merged PR land this branch?', () => {
  const cases = [
    ['no tip survives', {}, 'landed'],
    [
      'both tips equal the merged head',
      { local: 'H1', remote: 'H1' },
      'landed',
    ],
    [
      'the local tip is behind a head GitHub updated',
      { local: 'H0', ancestors: ['H0'] },
      'landed',
    ],
    ['the local tip is past the merged head', { local: 'H2' }, 'superseded'],
    [
      'only origin holds the new work',
      { local: 'H1', remote: 'H2' },
      'superseded',
    ],
    [
      'new local work outranks an unreadable origin',
      { local: 'H2', remote: 'unreachable' },
      'superseded',
    ],
  ];
  for (const [name, git, kind] of cases) {
    it(`${name} → ${kind}`, async () => {
      assert.equal((await resolve([MERGED], git)).kind, kind);
    });
  }

  it('an unreachable origin is unknown, and names the tip', async () => {
    const head = await resolve([MERGED], { remote: 'unreachable' });
    assert.equal(head.kind, 'unknown');
    assert.match(head.detail, /origin refs\/heads\/story-1/);
  });

  it('a merged row with no head commit is unknown while a tip survives', async () => {
    const row = { ...MERGED, headRefOid: undefined };
    const head = await resolve([row], { local: 'H1' });
    assert.equal(head.kind, 'unknown');
    assert.match(head.detail, /head commit of PR #7/);
  });

  it('fetches the PR head once when its object is absent locally', async () => {
    const head = await resolve([MERGED], {
      local: 'H0',
      ancestors: ['H0'],
      missing: ['H1'],
    });
    assert.equal(head.kind, 'landed');
    assert.equal(
      head.calls.filter((c) => c.at(-1) === 'refs/pull/7/head').length,
      1,
    );
  });

  it('stays unknown when the tip cannot be resolved even after the fetch', async () => {
    const head = await resolve([MERGED], { remote: 'H9', missing: ['H9'] });
    assert.equal(head.kind, 'unknown');
    assert.match(head.detail, /whether PR #7 contains/);
  });

  it('carries a CLOSED PR only when it is newer than the merged one', async () => {
    const closed = { url: `${URL}8`, state: 'CLOSED' };
    const newer = await resolve([closed, MERGED], { local: 'H2' });
    assert.equal(newer.closed.number, 8);
    const older = await resolve([MERGED, closed], { local: 'H2' });
    assert.equal(older.closed, null);
  });
});

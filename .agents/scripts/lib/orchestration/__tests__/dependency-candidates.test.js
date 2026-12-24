/**
 * dependency-candidates.test.js — cross-plan footprint overlap.
 *
 * The load-bearing behaviour: overlap is computed on **declared footprints**,
 * so the planner sees the collision the wave runner would later enforce.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findDependencyCandidates } from '../dependency-candidates.js';

function storyIssue({ number, title = 'A Story', paths = [], state = 'open' }) {
  const changes = paths
    .map((p) => `- \`${p}\` — refactors-existing`)
    .join('\n');
  return {
    // The mapped ticket shape `listTicketsByLabel` returns: `id` is the issue
    // number. A raw REST payload would name the database id `id`, which is
    // exactly the confusion the declared read exists to remove.
    id: number,
    title,
    state,
    labels: ['type::story'],
    body: [
      '## Goal',
      '',
      'Do the thing.',
      '',
      '## Changes',
      '',
      changes,
      '',
      '## Acceptance',
      '',
      '- [ ] AC-1: it works',
      '',
      '## Verify',
      '',
      '- npm test (unit)',
      '',
    ].join('\n'),
  };
}

describe('findDependencyCandidates — overlap detection', () => {
  it('surfaces only Stories whose declared paths actually intersect', () => {
    const openStories = [
      storyIssue({ number: 11, paths: ['src/a.js', 'src/b.js'] }),
      storyIssue({ number: 12, paths: ['docs/unrelated.md'] }),
    ];

    const out = findDependencyCandidates({
      predictedPaths: ['src/b.js'],
      openStories,
    });

    assert.equal(out.length, 1);
    assert.equal(out[0].id, 11);
    assert.deepEqual(out[0].overlappingPaths, ['src/b.js']);
  });

  it('ranks the most entangled Story first, tie-breaking on id', () => {
    const openStories = [
      storyIssue({ number: 30, paths: ['a.js'] }),
      storyIssue({ number: 20, paths: ['a.js', 'b.js'] }),
      storyIssue({ number: 10, paths: ['b.js'] }),
    ];

    const out = findDependencyCandidates({
      predictedPaths: ['a.js', 'b.js'],
      openStories,
    });

    assert.deepEqual(
      out.map((c) => c.id),
      [20, 10, 30],
    );
  });

  it('excludes ids the caller already knows about', () => {
    const openStories = [storyIssue({ number: 40, paths: ['a.js'] })];

    const out = findDependencyCandidates({
      predictedPaths: ['a.js'],
      openStories,
      excludeIds: [40],
    });

    assert.deepEqual(out, []);
  });

  it('skips a Story with no declared footprint rather than guessing from prose', () => {
    const openStories = [
      {
        id: 50,
        title: 'Prose only',
        state: 'open',
        body: 'Touches a.js somewhere.',
      },
    ];

    assert.deepEqual(
      findDependencyCandidates({ predictedPaths: ['a.js'], openStories }),
      [],
    );
  });
});

describe('findDependencyCandidates — an unreadable Story', () => {
  it('skips a Story whose body does not parse and keeps the others', () => {
    const broken = {
      ...storyIssue({ number: 70, paths: ['a.js'] }),
      body: '## Goal\n\nX.\n\n## Changes\n\n- rework the whole thing by hand\n',
    };
    const out = findDependencyCandidates({
      predictedPaths: ['a.js'],
      openStories: [broken, storyIssue({ number: 71, paths: ['a.js'] })],
    });
    assert.deepEqual(
      out.map((c) => c.id),
      [71],
    );
  });
});

describe('findDependencyCandidates — the no-op path', () => {
  it('returns [] when the seed named no paths', () => {
    const openStories = [storyIssue({ number: 60, paths: ['a.js'] })];
    for (const predictedPaths of [[], ['  '], undefined]) {
      assert.deepEqual(
        findDependencyCandidates({ predictedPaths, openStories }),
        [],
      );
    }
  });
});

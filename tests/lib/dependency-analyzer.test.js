import assert from 'node:assert/strict';
import test from 'node:test';
import { computeStoryWaves } from '../../.agents/scripts/lib/orchestration/dependency-analyzer.js';

// computeStoryWaves — story-level wave assignment from explicit `blocked by`
// declarations and cross-story task dependencies.

function storyGroup(storyId, tasks = []) {
  return { storyId, storyTitle: `Story ${storyId}`, type: 'story', tasks };
}

test('computeStoryWaves: independent stories share wave 0', () => {
  const groups = new Map([
    [100, storyGroup(100)],
    [200, storyGroup(200)],
  ]);

  const waves = computeStoryWaves(groups, new Map());
  assert.strictEqual(waves.get(100), 0);
  assert.strictEqual(waves.get(200), 0);
});

test('computeStoryWaves: focus areas no longer serialize stories (engine removed)', () => {
  const groups = new Map([
    [
      100,
      storyGroup(100, [
        { id: 1001, dependsOn: [], focusAreas: ['apps/api/media'] },
      ]),
    ],
    [
      200,
      storyGroup(200, [
        { id: 2001, dependsOn: [], focusAreas: ['apps/api/media'] },
      ]),
    ],
  ]);

  const waves = computeStoryWaves(groups, new Map());
  assert.strictEqual(waves.get(100), 0);
  assert.strictEqual(waves.get(200), 0);
});

test('computeStoryWaves: explicit blocked-by serializes the blocked story', () => {
  const groups = new Map([
    [100, storyGroup(100)],
    [200, storyGroup(200)],
  ]);
  const explicitDeps = new Map([[200, [100]]]);

  const waves = computeStoryWaves(groups, explicitDeps);
  assert.strictEqual(waves.get(100), 0);
  assert.strictEqual(waves.get(200), 1);
});

test('computeStoryWaves: ignores explicit deps on stories outside the group', () => {
  const groups = new Map([[100, storyGroup(100)]]);
  const explicitDeps = new Map([[100, [999]]]);

  const waves = computeStoryWaves(groups, explicitDeps);
  assert.strictEqual(waves.get(100), 0);
});

test('computeStoryWaves: cross-story task dependency serializes stories', () => {
  const groups = new Map([
    [100, storyGroup(100, [{ id: 1001, dependsOn: [] }])],
    [200, storyGroup(200, [{ id: 2001, dependsOn: [1001] }])],
  ]);

  const waves = computeStoryWaves(groups, new Map());
  assert.strictEqual(waves.get(100), 0);
  assert.strictEqual(waves.get(200), 1);
});

test('computeStoryWaves: explicit chain produces ascending waves', () => {
  const groups = new Map([
    [100, storyGroup(100)],
    [200, storyGroup(200)],
    [300, storyGroup(300)],
  ]);
  const explicitDeps = new Map([
    [200, [100]],
    [300, [200]],
  ]);

  const waves = computeStoryWaves(groups, explicitDeps);
  assert.strictEqual(waves.get(100), 0);
  assert.strictEqual(waves.get(200), 1);
  assert.strictEqual(waves.get(300), 2);
});

test('computeStoryWaves: throws on a dependency cycle', () => {
  const groups = new Map([
    [100, storyGroup(100)],
    [200, storyGroup(200)],
  ]);
  const explicitDeps = new Map([
    [100, [200]],
    [200, [100]],
  ]);

  assert.throws(
    () => computeStoryWaves(groups, explicitDeps),
    /dependency cycle detected/i,
  );
});

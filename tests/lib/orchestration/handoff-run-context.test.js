import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { spawnStreamAsync } from '../../../.agents/scripts/lib/child-exec.js';
import { gitSpawn } from '../../../.agents/scripts/lib/git-utils.js';
import { readStoryContract } from '../../../.agents/scripts/lib/orchestration/story-contract.js';
import {
  createContext,
  sharedDeps,
} from '../../../.agents/scripts/lib/orchestration/story-handoff/run-context.js';
import { PROJECT_ROOT } from '../../../.agents/scripts/lib/project-root.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

test('sharedDeps defaults its I/O to the real implementations', () => {
  const io = sharedDeps({ project: { paths: { tempRoot: 'temp' } } }, {});
  assert.equal(io.git, gitSpawn);
  assert.equal(io.runCommand, spawnStreamAsync);
  assert.equal(io.readContract, readStoryContract);
  assert.equal(io.env, process.env);
  assert.equal(io.now, Date.now);
  assert.equal(io.evidenceCwd, PROJECT_ROOT);
  assert.equal(path.basename(io.logDir), 'orchestration');
  assert.equal(io.progress('TAG', 'message'), undefined);
});

/** The base commit a run starts with, over a git whose merge-base is `git`'s. */
function startingBase(mergeBase, baseSync = null) {
  const config = { project: { baseBranch: 'main' } };
  const logDir = makeTempDir('run-context-');
  const git = (_cwd, verb) =>
    verb === 'merge-base' ? mergeBase : { status: 1 };
  const ctx = createContext(
    { storyId: 1, cwd: logDir, config, baseBranch: 'main', baseSync },
    sharedDeps(config, { git, logDir }),
    { readPackageScriptsFn: () => ({}) },
  );
  return ctx.baselineRef;
}

test('a run starts with the base commit its branch contains', () => {
  const contained = { status: 0, stdout: 'c0ntained\n' };
  assert.equal(startingBase(contained), 'c0ntained');
  assert.equal(
    startingBase(contained, { baselineRef: 'synced' }),
    'synced',
    "close's own sync decides",
  );
  assert.equal(
    startingBase(contained, { baselineRef: undefined }),
    'c0ntained',
    'a close that synced nothing',
  );
  assert.equal(startingBase({ status: 1, stdout: '' }), undefined);
});

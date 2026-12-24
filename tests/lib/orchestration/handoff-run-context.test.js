import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { spawnStreamAsync } from '../../../.agents/scripts/lib/child-exec.js';
import { gitSpawn } from '../../../.agents/scripts/lib/git-utils.js';
import { readStoryContract } from '../../../.agents/scripts/lib/orchestration/story-contract.js';
import { sharedDeps } from '../../../.agents/scripts/lib/orchestration/story-handoff/run-context.js';
import { PROJECT_ROOT } from '../../../.agents/scripts/lib/project-root.js';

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

/**
 * A Story that deletes a file must not hand that path to biome: a missing
 * path fails the format gate with `fs/cantRead`. The gate's scope and the argv
 * it spawns are driven against a real git repo.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';

import { listChangedFilesForFormatGate } from '../../../.agents/scripts/lib/close-validation/commands.js';
import { buildDefaultGates } from '../../../.agents/scripts/lib/close-validation/gates.js';
import { applyChangedFileScope } from '../../../.agents/scripts/lib/close-validation/runner.js';
import { gitSync } from '../../../.agents/scripts/lib/git-utils.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';

let root;

before(() => {
  root = makeTempDir('format-gate-deleted-');
  const git = (...args) => gitSync(root, ...args);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  fs.writeFileSync(path.join(root, 'keep.js'), 'export const k = 1;\n');
  fs.writeFileSync(path.join(root, 'gone.js'), 'export const g = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: seed');
  git('checkout', '-q', '-b', 'story-1');
  fs.rmSync(path.join(root, 'gone.js'));
  fs.writeFileSync(path.join(root, 'keep.js'), 'export const k = 2;\n');
  fs.writeFileSync(path.join(root, 'added.json'), '{}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'feat: delete gone.js');
});

describe('format gate scope excludes deleted paths', () => {
  it('listChangedFilesForFormatGate omits a deleted .js path', () => {
    const files = listChangedFilesForFormatGate({ cwd: root, baseRef: 'main' });
    assert.deepEqual(files.sort(), ['added.json', 'keep.js']);
  });

  it('the gate never hands a deleted .js path to the formatter', () => {
    const gate = buildDefaultGates({ cwd: root, baseBranch: 'main' }).find(
      (g) => g.name === 'format',
    );
    const run = applyChangedFileScope({ gate, spawnCwd: root, log: () => {} });
    assert.equal(run.skip, false);
    assert.ok(run.args.includes('keep.js'));
    assert.ok(run.args.includes('added.json'));
    assert.ok(!run.args.includes('gone.js'));
  });
});

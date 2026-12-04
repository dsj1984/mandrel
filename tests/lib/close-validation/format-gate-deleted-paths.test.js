/**
 * A Story that deletes a file must not hand that path to biome: a missing
 * path fails the format gate with `fs/cantRead`. Both the gate's scope and
 * close's scoped autofix list are driven against a real git repo.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';

import { listChangedFilesForFormatGate } from '../../../.agents/scripts/lib/close-validation/commands.js';
import { gitSync } from '../../../.agents/scripts/lib/git-utils.js';
import { runScopedFormatAutofix } from '../../../.agents/scripts/lib/orchestration/story-close/format-autofix.js';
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

  it('the scoped autofix never hands a deleted .js path to the formatter', () => {
    const formatterCalls = [];
    const out = runScopedFormatAutofix({
      cwd: root,
      storyId: 1,
      baseBranch: 'main',
      storyBranch: 'story-1',
      logger: { info: () => {}, warn: () => {} },
      gitSync: (args, opts) => execFileSync('git', args, opts),
      spawnSync: (_file, args) => {
        formatterCalls.push(args);
        return '';
      },
    });
    assert.equal(out.ran, true);
    assert.equal(formatterCalls.length, 1);
    assert.ok(formatterCalls[0].includes('keep.js'));
    assert.ok(!formatterCalls[0].includes('gone.js'));
  });
});
